/**
 * Reading a browser database's stored bytes from the rows themselves: a full count, the
 * count of a range about to be cleared, and loading the shared count when a database
 * opens (`stored_bytes.js`).
 */

const {
    BLOBS_PREFIX,
    RECORDED_ROW_BYTES,
    RECOUNT_BATCH_SIZE,
    RECOUNT_KEY,
    SIZE_KEY_PREFIX,
    SIZE_KEY_UPPER_BOUND,
    TOTAL_KEY,
    StoredBytesStateClass,
    driftCallsForRecount,
    isUncountedKey,
    parseTotal,
    rawKeyOfSizeKey,
    sizeKeyFor,
    storedText,
    totalText,
    utf8ByteLength,
} = require('./stored_bytes');

const { isStorageFullError } = require('../../../storage_full');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./stored_bytes').StoredBytesState} StoredBytesState */
/** @typedef {(operations: Array<Record<string, unknown>>) => Promise<void>} RawBatch */

const textDecoder = new TextDecoder();

/** Thrown when a raw read of the root database yields something that is not a stored row. */
class StoredRowReadError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'StoredRowReadError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is StoredRowReadError}
 */
function isStoredRowReadError(object) {
    return object instanceof StoredRowReadError;
}

/**
 * @param {unknown} key
 * @returns {string}
 */
function keyText(key) {
    if (typeof key === 'string') {
        return key;
    }
    if (key instanceof Uint8Array) {
        return textDecoder.decode(key);
    }
    throw new StoredRowReadError('A raw read yielded a key that is neither text nor bytes');
}

/**
 * The rows of a raw range of the root database, each as its key's text and its value's
 * stored bytes. `range` holds the bounds (and `keyEncoding`, `limit`, `reverse`) of the
 * range, as a range clear receives them.
 * @param {RootLevelType} db
 * @param {Record<string, unknown>} range
 * @returns {AsyncIterable<[string, Uint8Array]>}
 */
async function* rawRows(db, range) {
    /** @type {AsyncIterable<unknown>} */
    const iterator = Reflect.apply(db.iterator, db, [{ keyEncoding: 'utf8', ...range, valueEncoding: 'view' }]);
    for await (const entry of iterator) {
        if (!Array.isArray(entry) || !(entry[1] instanceof Uint8Array)) {
            throw new StoredRowReadError('A raw read yielded an entry that is not a key and stored bytes');
        }
        yield [keyText(entry[0]), entry[1]];
    }
}

/**
 * The keys of a raw range of the root database, without reading their values.
 * @param {RootLevelType} db
 * @param {{ gte: string, lt: string }} range
 * @returns {AsyncIterable<string>}
 */
async function* rawKeys(db, range) {
    /** @type {AsyncIterable<unknown>} */
    const iterator = Reflect.apply(db.keys, db, [{ keyEncoding: 'utf8', ...range }]);
    for await (const key of iterator) {
        yield keyText(key);
    }
}

/**
 * What a counted range holds.
 * @typedef {object} CountedRows
 * @property {number} bytes
 * @property {number} blobBytes
 * @property {Map<string, number>} recorded - The rows of `RECORDED_ROW_BYTES` or more.
 * @property {Array<string>} noticed - The keys the caller asked to be told of.
 */

/**
 * Count the rows a range holds, leaving out the uncounted ones (`UNCOUNTED_PREFIXES`).
 * @param {RootLevelType} db
 * @param {Record<string, unknown>} range
 * @param {(rawKey: string) => boolean} [notice] - Which keys to list in `noticed`, counted or not.
 * @returns {Promise<CountedRows>}
 */
async function countRows(db, range, notice = () => false) {
    /** @type {CountedRows} */
    const counted = { bytes: 0, blobBytes: 0, recorded: new Map(), noticed: [] };
    for await (const [key, value] of rawRows(db, range)) {
        if (notice(key)) {
            counted.noticed.push(key);
        }
        if (isUncountedKey(key)) {
            continue;
        }
        const rowBytes = utf8ByteLength(key) + value.byteLength;
        counted.bytes += rowBytes;
        if (key.startsWith(BLOBS_PREFIX)) {
            counted.blobBytes += rowBytes;
        }
        if (rowBytes >= RECORDED_ROW_BYTES) {
            counted.recorded.set(key, rowBytes);
        }
    }
    return counted;
}

/**
 * The bounds of a range clear's options, as a raw range.
 * @param {unknown} options
 * @returns {Record<string, unknown>}
 */
function rangeOfClearOptions(options) {
    /** @type {Record<string, unknown>} */
    const range = {};
    if (typeof options !== 'object' || options === null) {
        return range;
    }
    for (const name of ['gt', 'gte', 'lt', 'lte', 'limit', 'reverse', 'keyEncoding']) {
        const value = Reflect.get(options, name);
        if (value !== undefined && value !== null) {
            range[name] = value;
        }
    }
    return range;
}

/**
 * Count what a range clear with these options is about to remove.
 * @param {RootLevelType} db
 * @param {unknown} options
 * @param {(rawKey: string) => boolean} [notice] - Which keys of the range to list in `noticed`.
 * @returns {Promise<CountedRows>}
 */
async function countRange(db, options, notice = undefined) {
    return await countRows(db, rangeOfClearOptions(options), notice);
}

/**
 * Write operations in chunks, the last chunk ending with the total and the removal of
 * the recount marker, so the marker stays until everything before it is written.
 * @param {RawBatch} rawBatch
 * @param {StoredBytesState} state
 * @param {Array<Record<string, unknown>>} operations
 * @returns {Promise<void>}
 */
async function writeEndingWithTotal(rawBatch, state, operations) {
    for (let start = 0; start < operations.length; start += RECOUNT_BATCH_SIZE) {
        await rawBatch(operations.slice(start, start + RECOUNT_BATCH_SIZE));
    }
    // The total is read only now: a delete among the operations is counted as it is written.
    await rawBatch([
        { type: 'put', key: TOTAL_KEY, value: totalText(state), keyEncoding: 'utf8', valueEncoding: 'utf8' },
        { type: 'del', key: RECOUNT_KEY, keyEncoding: 'utf8' },
    ]);
}

/**
 * Take a cleared range out of the count, once the clear is done, and write `extra`
 * (which the write hook counts) before the total.
 * @param {StoredBytesState} state
 * @param {RawBatch} rawBatch
 * @param {CountedRows} removed
 * @param {ReadonlyArray<Record<string, unknown>>} [extra]
 * @returns {Promise<void>}
 */
async function rewriteAfterClear(state, rawBatch, removed, extra = []) {
    state.bytes -= removed.bytes;
    state.blobBytes -= removed.blobBytes;
    /** @type {Array<Record<string, unknown>>} */
    const operations = [...extra];
    for (const rawKey of removed.recorded.keys()) {
        state.sizes.delete(rawKey);
        operations.push({ type: 'del', key: sizeKeyFor(rawKey), keyEncoding: 'utf8' });
    }
    await writeEndingWithTotal(rawBatch, state, operations);
}

/**
 * Count every row, replace `state` with the result and write it, with the size of every
 * row of `RECORDED_ROW_BYTES` or more. The recount marker is written first and removed
 * last, so an interrupted recount is redone at the next open.
 * @param {RootLevelType} db
 * @param {RawBatch} rawBatch
 * @param {StoredBytesState} state
 * @returns {Promise<void>}
 */
async function recountStoredBytes(db, rawBatch, state) {
    await rawBatch([{ type: 'put', key: RECOUNT_KEY, value: 'true', keyEncoding: 'utf8', valueEncoding: 'utf8' }]);
    const counted = await countRows(db, {});
    /** @type {Array<Record<string, unknown>>} */
    const operations = [];
    for await (const sizeKey of rawKeys(db, { gte: SIZE_KEY_PREFIX, lt: SIZE_KEY_UPPER_BOUND })) {
        if (!counted.recorded.has(rawKeyOfSizeKey(sizeKey))) {
            operations.push({ type: 'del', key: sizeKey, keyEncoding: 'utf8' });
        }
    }
    for (const [rawKey, rowBytes] of counted.recorded) {
        operations.push({ type: 'put', key: sizeKeyFor(rawKey), value: String(rowBytes), keyEncoding: 'utf8', valueEncoding: 'utf8' });
    }
    state.bytes = counted.bytes;
    state.blobBytes = counted.blobBytes;
    state.driftBytes = 0;
    state.sizes = counted.recorded;
    await writeEndingWithTotal(rawBatch, state, operations);
    state.recountOwed = false;
}

/**
 * `recountStoredBytes`, as far as a browser's full storage lets it: when it refuses the
 * count's writes, the count is kept in memory alone, and the next batch that is written
 * writes the recount marker with it (`recountOwed`), so the next open counts again. So
 * opening a database never fails for a full storage (`docs/specs/skrynia-browser-runtime.md`,
 * "An update is one switch").
 * @param {RootLevelType} db
 * @param {RawBatch} rawBatch
 * @param {StoredBytesState} state
 * @returns {Promise<void>}
 */
async function recountAsFarAsStored(db, rawBatch, state) {
    try {
        await recountStoredBytes(db, rawBatch, state);
    } catch (error) {
        if (!isStorageFullError(error)) throw error;
        const counted = await countRows(db, {});
        state.bytes = counted.bytes;
        state.blobBytes = counted.blobBytes;
        state.driftBytes = 0;
        state.sizes = counted.recorded;
        state.recountOwed = true;
    }
}

/**
 * @param {RootLevelType} db
 * @param {string} key
 * @returns {Promise<string | undefined>}
 */
async function rawGetText(db, key) {
    /** @type {unknown} */
    const value = await Reflect.apply(db.get, db, [key, { keyEncoding: 'utf8', valueEncoding: 'view' }]);
    return value instanceof Uint8Array ? storedText(value) : undefined;
}

/**
 * The count a database holds, or a fresh count when it holds none, holds the recount
 * marker, or has drifted past its bound; a fresh count the full storage refuses to
 * write stays in memory (`recountAsFarAsStored`).
 * @param {RootLevelType} db
 * @param {RawBatch} rawBatch
 * @returns {Promise<StoredBytesState>}
 */
async function loadStoredBytes(db, rawBatch) {
    const state = new StoredBytesStateClass();
    const totalStored = await rawGetText(db, TOTAL_KEY);
    const marker = await rawGetText(db, RECOUNT_KEY);
    const total = totalStored === undefined ? undefined : parseTotal(parseJsonOrUndefined(totalStored));
    if (total === undefined || marker !== undefined) {
        await recountAsFarAsStored(db, rawBatch, state);
        return state;
    }
    state.bytes = total.bytes;
    state.blobBytes = total.blobBytes;
    state.driftBytes = total.driftBytes;
    for await (const [sizeKey, value] of rawRows(db, { gte: SIZE_KEY_PREFIX, lt: SIZE_KEY_UPPER_BOUND })) {
        state.sizes.set(rawKeyOfSizeKey(sizeKey), Number(storedText(value)));
    }
    if (driftCallsForRecount(state)) {
        await recountAsFarAsStored(db, rawBatch, state);
    }
    return state;
}

/**
 * @param {string} text
 * @returns {unknown}
 */
function parseJsonOrUndefined(text) {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

/**
 * The count a full read of the database gives now, without writing anything.
 * @param {RootLevelType} db
 * @returns {Promise<{ bytes: number, blobBytes: number }>}
 */
async function measureStoredBytes(db) {
    const counted = await countRows(db, {});
    return { bytes: counted.bytes, blobBytes: counted.blobBytes };
}

module.exports = {
    StoredRowReadError,
    countRange,
    isStoredRowReadError,
    loadStoredBytes,
    measureStoredBytes,
    rawKeys,
    rawRows,
    recountStoredBytes,
    rewriteAfterClear,
};
