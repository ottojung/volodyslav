/**
 * The write path of a browser database (`docs/specs/skrynia-local-storage-limit.md`,
 * "Where the bytes live locally" and "Counting bytes").
 *
 * One prewrite hook sees every operation the root Level database commits, whichever
 * sublevel or raw accessor issued it, and runs inside the batch it belongs to:
 *
 * - a `values` row of a replica or of the synchronization staging namespace whose
 *   stored bytes are `VALUE_BLOB_THRESHOLD_BYTES` or more becomes a stub, and its bytes
 *   are put in the `blobs` table by an operation added to the same batch, so the stub
 *   and its blob are committed together or not at all;
 * - every row's key and value bytes, as stored, are added to the shared count
 *   (`stored_bytes.js`), and the size of a large row is recorded in the same batch.
 *
 * The root's `batch` is wrapped so that every batch ends with the access times not yet
 * written out (`access_times.js`) and a write of the total, and its `clear` so that a
 * range clear, which no hook sees, is counted. Values are encoded
 * once, by the hook, into the format the store keeps them in, and the batch then stores
 * them as they are.
 */

const crypto = require('crypto');
const { Buffer } = require('buffer');
const {
    BLOBS_SUBLEVEL_NAME,
    VALUES_ROW_PREFIXES,
    VALUE_BLOB_THRESHOLD_BYTES,
    valueStubText,
} = require('./value_blobs');
const {
    BLOBS_PREFIX,
    RECORDED_ROW_BYTES,
    RECOUNT_KEY,
    STORAGE_PREFIX,
    TOTAL_KEY,
    isUncountedKey,
    sizeKeyFor,
    storedByteLength,
    textBytes,
    totalText,
    utf8ByteLength,
} = require('./stored_bytes');
const { countRange, rewriteAfterClear } = require('./stored_bytes_recount');
const stubIndex = require('./stub_index');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./stored_bytes').StoredBytesState} StoredBytesState */
/** @typedef {import('./access_times').AccessTimes} AccessTimes */
/** @typedef {Record<string | symbol, unknown>} HookOperation */

/** Marks the operation the batch wrapper appends to carry the total. */
const TOTAL_OPERATION = Symbol('stored-bytes-total');

/**
 * Set on an operation, to a number, by a writer that knows the stored bytes (key and
 * value) of the row the operation replaces or deletes, 0 when there is none. The count
 * then subtracts exactly that, and its drift bound does not grow. The Journal drop and
 * restore steps (`journal_rows_raw.js`) set it, because they read every row they replace.
 */
const PRIOR_ROW_BYTES = Symbol('stored-bytes-prior-row');

const textDecoder = new TextDecoder();

/**
 * The raw prefixes of the rows a drop pass reads to decide which values it may drop:
 * the `values` rows of both replicas and the staging namespace, and the `global` rows
 * of both replicas (identifier maps, database versions).
 */
const VALUE_INDEX_PREFIXES = Object.freeze([...VALUES_ROW_PREFIXES, '!x!!global!', '!y!!global!']);

/**
 * How many writes this process has made to rows under `VALUE_INDEX_PREFIXES`, and range
 * clears, in every browser database. A reader that kept what it read of those rows
 * reads them again when the count has moved since (`value_cache/blob_index.js`).
 */
let valueIndexWrites = 0;

/** @returns {number} */
function valueIndexWriteCount() {
    return valueIndexWrites;
}

/**
 * How many batches and range clears this process has committed, or tried to, in every
 * browser database. While it stands still, no count this process read has changed, so
 * a reader that kept one need not open the database to read it again.
 */
let storedWrites = 0;

/** @returns {number} */
function storedWriteCount() {
    return storedWrites;
}

/** Thrown when the hook meets an operation it cannot read, or a write before the count is loaded. */
class StoredBytesHookError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'StoredBytesHookError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is StoredBytesHookError}
 */
function isStoredBytesHookError(object) {
    return object instanceof StoredBytesHookError;
}

/**
 * What one batch changed in the shared count, kept so a batch that fails is taken back.
 */
class BatchDeltaClass {
    bytes = 0;
    blobBytes = 0;
    driftBytes = 0;
    /** @type {Map<string, number | undefined>} */
    priorSizes = new Map();
    /** @type {Map<string, string | undefined>} */
    priorStubs = new Map();
    /**
     * The hashes whose last naming row the batch overwrote or deleted. Their blobs are
     * deleted at the batch's end, unless a later operation of the batch names them again.
     * @type {Set<string>}
     */
    released = new Set();
}

/** @typedef {(operations: Array<unknown>, options: unknown) => Promise<void>} StoreBatch */

/**
 * The counting installed on one root Level database. `state` is set once the shared count
 * is loaded (`stored_bytes_open.js`); `delta` collects the batch being hooked.
 */
class StoredBytesCountingClass {
    /** @type {StoredBytesState | undefined} */
    state = undefined;
    /** @type {BatchDeltaClass | undefined} */
    delta = undefined;
    /**
     * The store's own batch, under the hook, without the access times and the total.
     * @type {StoreBatch}
     */
    store;
    /**
     * The app version this process runs, which the stub index's marker records
     * (`stub_index.js`).
     * @type {string}
     */
    version;

    /**
     * @param {StoreBatch} store
     * @param {string} version
     */
    constructor(store, version) {
        this.store = store;
        this.version = version;
    }

    /**
     * Write bookkeeping and blob deletes in one batch, through the hook, taking back what
     * the hook counted when the batch fails, as `batch` does.
     * @param {Array<Record<string, unknown>>} operations
     * @returns {Promise<void>}
     */
    rawBatch = async (operations) => {
        await writeCounted(this, operations, { keyEncoding: 'utf8' }, () => undefined);
    };
}

/** @typedef {StoredBytesCountingClass} StoredBytesCounting */

/**
 * @param {StoredBytesCounting} counting
 * @returns {StoredBytesState}
 */
function requireState(counting) {
    if (counting.state === undefined) {
        throw new StoredBytesHookError('A browser database was written before its stored-byte count was loaded');
    }
    return counting.state;
}

/**
 * @param {HookOperation} op
 * @returns {string}
 */
function rawKeyOf(op) {
    const key = op['key'];
    const keyText = typeof key === 'string' ? key : key instanceof Uint8Array ? textDecoder.decode(key) : String(key);
    const sublevel = op['sublevel'];
    if (typeof sublevel === 'object' && sublevel !== null && 'prefix' in sublevel && typeof sublevel.prefix === 'string') {
        return sublevel.prefix + keyText;
    }
    return keyText;
}

/**
 * Encode the operation's value once, into the format the store keeps it in, and leave
 * the operation carrying the encoded value and that format.
 * @param {HookOperation} op
 * @returns {{ stored: string | Uint8Array, format: string }}
 */
function encodeInPlace(op) {
    const encoding = op['valueEncoding'];
    if (typeof encoding !== 'object' || encoding === null || !('encode' in encoding) || !('format' in encoding)
        || typeof encoding.encode !== 'function' || typeof encoding.format !== 'string') {
        throw new StoredBytesHookError('A put reached the stored-byte hook without a resolved value encoding');
    }
    const stored = encoding.encode(op['value']);
    if (typeof stored !== 'string' && !(stored instanceof Uint8Array)) {
        throw new StoredBytesHookError(`The ${encoding.format} encoding produced neither text nor bytes`);
    }
    op['value'] = stored;
    op['valueEncoding'] = encoding.format;
    return { stored, format: encoding.format };
}

/**
 * `text` in the format the store keeps values of `format` in.
 * @param {string} text
 * @param {string} format
 * @returns {string | Uint8Array}
 */
function inFormat(text, format) {
    if (format === 'utf8') {
        return text;
    }
    return format === 'buffer' ? Buffer.from(text, 'utf8') : textBytes(text);
}

/**
 * @param {StoredBytesCounting} counting
 * @param {string} rawKey
 * @param {number} bytesChange
 * @param {number} driftChange
 * @param {number | undefined} nextSize - The size to record, or `undefined` to record none.
 * @param {(extra: Record<string, unknown>) => void} add
 */
function apply(counting, rawKey, bytesChange, driftChange, nextSize, add) {
    const state = requireState(counting);
    const previous = state.sizes.get(rawKey);
    const isBlob = rawKey.startsWith(BLOBS_PREFIX);
    const delta = counting.delta;
    if (delta !== undefined && !delta.priorSizes.has(rawKey)) {
        delta.priorSizes.set(rawKey, previous);
    }
    state.bytes += bytesChange;
    state.driftBytes += driftChange;
    if (isBlob) {
        state.blobBytes += bytesChange;
    }
    if (delta !== undefined) {
        delta.bytes += bytesChange;
        delta.driftBytes += driftChange;
        delta.blobBytes += isBlob ? bytesChange : 0;
    }
    if (nextSize === previous) {
        return;
    }
    if (nextSize === undefined) {
        state.sizes.delete(rawKey);
        add({ type: 'del', key: sizeKeyFor(rawKey), keyEncoding: 'utf8' });
    } else {
        state.sizes.set(rawKey, nextSize);
        add({ type: 'put', key: sizeKeyFor(rawKey), value: String(nextSize), keyEncoding: 'utf8', valueEncoding: 'utf8' });
    }
}

/**
 * What a write at `rawKey` replaces: the bytes to subtract, and how much the drift
 * bound grows because they are not known.
 * @param {StoredBytesCounting} counting
 * @param {string} rawKey
 * @param {number | undefined} known - `PRIOR_ROW_BYTES` of the operation.
 * @returns {{ previous: number, drift: number }}
 */
function replaced(counting, rawKey, known) {
    const recorded = requireState(counting).sizes.get(rawKey);
    if (recorded !== undefined) return { previous: recorded, drift: 0 };
    if (known !== undefined) return { previous: known, drift: 0 };
    // Every blob row is recorded, so a blob with no recorded size is new.
    return { previous: 0, drift: rawKey.startsWith(BLOBS_PREFIX) ? 0 : utf8ByteLength(rawKey) + RECORDED_ROW_BYTES };
}

/**
 * Count a put of a row of `rowBytes` at `rawKey`.
 * @param {StoredBytesCounting} counting
 * @param {string} rawKey
 * @param {number} rowBytes
 * @param {(extra: Record<string, unknown>) => void} add
 * @param {number | undefined} known
 */
function countPut(counting, rawKey, rowBytes, add, known) {
    const { previous, drift } = replaced(counting, rawKey, known);
    apply(counting, rawKey, rowBytes - previous, drift,
        rowBytes >= RECORDED_ROW_BYTES ? rowBytes : undefined, add);
}

/**
 * Count a delete of the row at `rawKey`.
 * @param {StoredBytesCounting} counting
 * @param {string} rawKey
 * @param {(extra: Record<string, unknown>) => void} add
 * @param {number | undefined} known
 */
function countDelete(counting, rawKey, add, known) {
    const { previous, drift } = replaced(counting, rawKey, known);
    apply(counting, rawKey, -previous, drift, undefined, add);
}

/**
 * @param {HookOperation} op
 * @returns {number | undefined}
 */
function knownPriorBytes(op) {
    const known = op[PRIOR_ROW_BYTES];
    return typeof known === 'number' ? known : undefined;
}

/**
 * Delete, through `add`, the stored blobs among `released` that no row names now.
 * @param {StoredBytesCounting} counting
 * @param {Iterable<string>} released
 * @param {(extra: Record<string, unknown>) => void} add
 */
function deleteUnnamedBlobs(counting, released, add) {
    for (const key of stubIndex.unnamedStoredBlobKeys(requireState(counting), released)) {
        add({ type: 'del', key, keyEncoding: 'utf8' });
        countDelete(counting, key, add, undefined);
    }
}

/**
 * Record which blob the `values` row at `rawKey` names after this operation. A blob
 * whose last name goes is deleted at the end of the batch (`BatchDeltaClass.released`),
 * so no write leaves a blob nothing names. Every write runs with a delta
 * (`writeCounted`); one without would delete the blob at once.
 * @param {StoredBytesCounting} counting
 * @param {string} rawKey
 * @param {string | undefined} sha256
 * @param {(extra: Record<string, unknown>) => void} add
 */
function nameBlob(counting, rawKey, sha256, add) {
    const delta = counting.delta;
    const released = stubIndex.nameBlob(requireState(counting), rawKey, sha256, add, delta?.priorStubs);
    if (released === undefined) return;
    if (delta !== undefined) delta.released.add(released);
    else deleteUnnamedBlobs(counting, [released], add);
}

/**
 * The prewrite hook's work for one operation.
 * @param {StoredBytesCounting} counting
 * @param {HookOperation} op
 * @param {(extra: Record<string, unknown>) => void} add
 */
function hookOperation(counting, op, add) {
    const rawKey = rawKeyOf(op);
    if (rawKey.startsWith(STORAGE_PREFIX)) {
        if (op[TOTAL_OPERATION] === true) {
            const delta = counting.delta;
            if (delta !== undefined) deleteUnnamedBlobs(counting, delta.released, add);
            op['value'] = totalText(requireState(counting));
            op['valueEncoding'] = 'utf8';
        }
        return;
    }
    if (VALUE_INDEX_PREFIXES.some((prefix) => rawKey.startsWith(prefix))) {
        valueIndexWrites += 1;
    }
    if (isUncountedKey(rawKey)) {
        return;
    }
    const valuesRow = VALUES_ROW_PREFIXES.some((prefix) => rawKey.startsWith(prefix));
    if (op['type'] === 'del') {
        countDelete(counting, rawKey, add, knownPriorBytes(op));
        if (valuesRow) nameBlob(counting, rawKey, undefined, add);
        return;
    }
    const { stored, format } = encodeInPlace(op);
    let row = stored;
    const valueBytes = storedByteLength(stored);
    /** @type {string | undefined} */
    let named = undefined;
    if (valueBytes >= VALUE_BLOB_THRESHOLD_BYTES && valuesRow) {
        const sha256 = crypto.createHash('sha256').update(stored).digest('hex');
        const blobKey = '!' + BLOBS_SUBLEVEL_NAME + '!' + sha256;
        add({ type: 'put', key: blobKey, value: stored, keyEncoding: 'utf8', valueEncoding: format });
        countPut(counting, blobKey, utf8ByteLength(blobKey) + valueBytes, add, undefined);
        row = inFormat(valueStubText(sha256, valueBytes), format);
        op['value'] = row;
        named = sha256;
    } else if (valuesRow) {
        // A stub copied as a row (the replica catch-up, a migration's carry) names its blob too.
        named = stubIndex.stubHashOfStored(stored);
    }
    countPut(counting, rawKey, utf8ByteLength(rawKey) + storedByteLength(row), add, knownPriorBytes(op));
    if (valuesRow) nameBlob(counting, rawKey, named, add);
}

/**
 * Take back what a failed batch added to the count, and leave the recount marker so a
 * total another batch wrote in the meantime is not trusted.
 * @param {StoredBytesCounting} counting
 * @param {BatchDeltaClass} delta
 * @returns {Promise<void>}
 */
async function takeBack(counting, delta) {
    const state = counting.state;
    // Before the count is loaded the hook counts nothing (it writes only bookkeeping then).
    if (state === undefined) return;
    state.bytes -= delta.bytes;
    state.blobBytes -= delta.blobBytes;
    state.driftBytes -= delta.driftBytes;
    for (const [rawKey, prior] of delta.priorSizes) {
        if (prior === undefined) {
            state.sizes.delete(rawKey);
        } else {
            state.sizes.set(rawKey, prior);
        }
    }
    stubIndex.takeBackStubs(state, delta.priorStubs);
    // The marker is bookkeeping the hook does not count, so it is written as it is.
    await counting.store([{ type: 'put', key: RECOUNT_KEY, value: 'true', keyEncoding: 'utf8', valueEncoding: 'utf8' }], { keyEncoding: 'utf8' })
        .catch(() => undefined);
}

/**
 * Write `operations` with the hook counting them into a fresh delta, and take the delta
 * back when the store refuses the batch. Every write of a browser database goes through
 * here: `batch` (and so every `put` and `del`, which the store turns into a batch while a
 * hook is installed) and the bookkeeping batches (`rawBatch`), so none that fails leaves
 * the count in memory short or over until the next open.
 * @param {StoredBytesCounting} counting
 * @param {Array<unknown>} operations
 * @param {unknown} options
 * @param {() => void} failed - Called before the take-back when the batch fails.
 * @returns {Promise<void>}
 */
async function writeCounted(counting, operations, options, failed) {
    const delta = new BatchDeltaClass();
    counting.delta = delta;
    /** @type {Promise<void>} */
    let written;
    try {
        // The hook runs for every operation before the store is called, so the
        // whole batch is counted into `delta` by the time this call returns.
        written = counting.store(operations, options);
    } finally {
        counting.delta = undefined;
    }
    try {
        await written;
    } catch (error) {
        failed();
        await takeBack(counting, delta);
        throw error;
    }
}

/**
 * Install the browser write path on a root Level database, before it opens.
 * @param {RootLevelType} db
 * @param {AccessTimes} accessTimes - The engine's access times, written out with every batch.
 * @param {string} version - The running app version.
 * @returns {StoredBytesCounting}
 */
function installStoredBytesCounting(db, accessTimes, version) {
    const originalBatch = db.batch;
    const previousClear = db.clear;
    const counting = new StoredBytesCountingClass(async (operations, options) => {
        await Reflect.apply(originalBatch, db, [operations, options]);
    }, version);
    db.hooks.prewrite.add((op, batch) => {
        hookOperation(counting, op, (extra) => { Reflect.apply(batch.add, batch, [extra]); });
    });
    /**
     * @param {unknown[]} args
     * @returns {Promise<void>}
     */
    async function countedBatch(...args) {
        const [operations, options] = args;
        if (!Array.isArray(operations)) {
            throw new StoredBytesHookError('A browser database writes only array batches');
        }
        if (operations.length === 0) {
            return;
        }
        storedWrites += 1;
        const total = { type: 'put', key: TOTAL_KEY, value: '', keyEncoding: 'utf8', valueEncoding: 'utf8', [TOTAL_OPERATION]: true };
        const times = accessTimes.takeWrites();
        // A count the full storage did not let the open write is recounted at the next
        // open: the marker goes with the first batch written (`recountAsFarAsStored`).
        const owed = counting.state?.recountOwed === true;
        const marker = owed ? [{ type: 'put', key: RECOUNT_KEY, value: 'true', keyEncoding: 'utf8', valueEncoding: 'utf8' }] : [];
        await writeCounted(counting, [...operations, ...times, ...marker, total], options, () => { accessTimes.writeFailed(times); });
        if (owed && counting.state !== undefined) counting.state.recountOwed = false;
    }
    /**
     * @param {unknown[]} args
     * @returns {Promise<void>}
     */
    async function countedClear(...args) {
        const [options] = args;
        valueIndexWrites += 1;
        storedWrites += 1;
        await counting.rawBatch([{ type: 'put', key: RECOUNT_KEY, value: 'true', keyEncoding: 'utf8', valueEncoding: 'utf8' }]);
        const state = requireState(counting);
        const removed = await countRange(db, options, (rawKey) => stubIndex.isIndexedKey(state, rawKey));
        await Reflect.apply(previousClear, db, args);
        // The stub rows cleared take their names with them; a blob left with none goes too.
        const stubs = stubIndex.afterClear(state, removed.noticed);
        await rewriteAfterClear(state, counting.rawBatch, removed, stubs.operations);
        if (stubs.rebuild) await stubIndex.rebuildStubIndex(db, counting.rawBatch, state, counting.version);
    }
    Object.defineProperty(db, 'batch', { value: countedBatch, writable: true, configurable: true });
    Object.defineProperty(db, 'clear', { value: countedClear, writable: true, configurable: true });
    return counting;
}

module.exports = {
    PRIOR_ROW_BYTES,
    StoredBytesHookError,
    installStoredBytesCounting,
    isStoredBytesHookError,
    requireState,
    storedWriteCount,
    valueIndexWriteCount,
};
