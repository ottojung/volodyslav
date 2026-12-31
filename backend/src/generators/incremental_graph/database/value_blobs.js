/**
 * Value rows of a browser database: inline, or a stub naming a row of the shared
 * `blobs` table (`docs/specs/skrynia-local-storage-limit.md`, "The stub" and "Where the
 * bytes live locally").
 *
 * In a browser database a `values` row whose stored bytes are `VALUE_BLOB_THRESHOLD_BYTES`
 * or more is stored as a stub `{"stub":1,"sha256":...,"bytes":N}`, and the row's own
 * bytes are stored once in the root-level `blobs` sublevel under their SHA-256. The
 * write path (`stored_bytes_hook.js`) does this inside the batch that writes the row, so
 * a stub is never on disk without its blob. Both replicas and the synchronization
 * staging namespace name blobs by hash, so a row copied between them as text shares
 * one blob.
 *
 * Reads go through `makeBlobBackedValuesDatabase`, which answers a stub with the blob's
 * value, so code above the database layer reads exactly the value that was written, and
 * records the blob's use in memory for the drop pass (`access_times.js`). A stub whose
 * blob is dropped reads as `MissingDataError`, or, inside a maintenance pass that
 * installed a fetcher (`value_item_fetcher.js`), as the value fetched from the cache
 * folder. `getRow` reads the row as it is stored, a stub unread, for code that only
 * compares rows by hash or carries a stub as it is, and `noFlushPutStub` writes one.
 *
 * A stub cannot be mistaken for a computed value: every `ComputedValue` carries a
 * `type`, and a stub has exactly the keys `stub`, `sha256` and `bytes`.
 */

const { MissingDataError, isMissingDataError, makeMissingDataError } = require('../../../missing_data');
const { makeTypedDatabase } = require('./typed_database');
const { currentValueItemFetcher } = require('./value_item_fetcher');
const { isComputedValue } = require('./computed_value');
const { SYNC_STAGING_SUBLEVEL_NAME, declaredValueEncodingForSublevelName } = require('./sublevel_encoding');
const { valueItemName } = require('./access_times');

/** A `values` row of this many stored bytes or more is kept in the `blobs` table. */
const VALUE_BLOB_THRESHOLD_BYTES = 4096;

/**
 * How many times a read that found a stub without its blob reads the row again. A write
 * that replaces the row between the two reads deletes the blob with its last name
 * (`stub_index.js`), so the row read again names what the read should answer.
 */
const ROW_REREADS = 3;

/** The root-level sublevel holding the bytes of large value rows, keyed by SHA-256. */
const BLOBS_SUBLEVEL_NAME = 'blobs';

/**
 * The raw-key prefix of the `values` rows of each namespace that may hold stubs: both
 * replicas and the synchronization staging namespace.
 * @type {ReadonlyArray<string>}
 */
const VALUES_ROW_PREFIXES = Object.freeze(['x', 'y', SYNC_STAGING_SUBLEVEL_NAME].map((name) => '!' + name + '!!values!'));

/** @typedef {import('./types').ComputedValue} ComputedValue */
/** @typedef {import('./types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./types').SublevelFormat} SublevelFormat */
/** @typedef {import('./root_database').ValuesDatabase} ValuesDatabase */
/** @typedef {import('./access_times').AccessTimes} AccessTimes */
/**
 * @template T
 * @template K
 * @typedef {import('./types').SimpleSublevel<T, K>} SimpleSublevel
 */
/**
 * The `blobs` sublevel. Its values are the stored JSON text of value rows, so reading
 * one through the JSON encoding yields the value the row held.
 * @typedef {import('abstract-level').AbstractSublevel<RootLevelType, SublevelFormat, string, ComputedValue>} BlobsSublevel
 */

/**
 * The properties that this class carries are:
 * - `sha256` is 64 lowercase hexadecimal digits;
 * - `bytes` is a non-negative integer.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through `parseValueStub(value)`, which returns a
 *   stub only after checking that `value` has exactly the keys `stub`, `sha256` and
 *   `bytes`, that `stub` is 1, that `sha256` matches `/^[0-9a-f]{64}$/` and that
 *   `bytes` is a non-negative safe integer.
 */
class ValueStubClass {
    /** @type {string} */
    sha256;
    /** @type {number} */
    bytes;
    /** @type {undefined} */
    __brand = undefined;

    /**
     * @param {string} sha256
     * @param {number} bytes
     */
    constructor(sha256, bytes) {
        this.sha256 = sha256;
        this.bytes = bytes;
    }
}

/** @typedef {ValueStubClass} ValueStub */

/**
 * @param {unknown} object
 * @returns {object is ValueStub}
 */
function isValueStub(object) {
    return object instanceof ValueStubClass;
}

/** Thrown when a write meets a row shape the database it writes to does not keep. */
class ValueRowError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'ValueRowError';
    }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * The stub a decoded `values` row is, or `undefined` for an inline value.
 * @param {unknown} value
 * @returns {ValueStub | undefined}
 */
function parseValueStub(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    if (Object.keys(value).length !== 3 || !('stub' in value) || !('sha256' in value) || !('bytes' in value)) {
        return undefined;
    }
    const { stub, sha256, bytes } = value;
    if (stub !== 1 || typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
        return undefined;
    }
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) {
        return undefined;
    }
    return new ValueStubClass(sha256, bytes);
}

/**
 * The stored text of the stub for a row whose bytes hash to `sha256`.
 * @param {string} sha256
 * @param {number} bytes
 * @returns {string}
 */
function valueStubText(sha256, bytes) {
    return JSON.stringify({ stub: 1, sha256, bytes });
}

/**
 * The stub a row's stored text is, or `undefined`. Reads only text short enough to be a
 * stub and shaped like one, so a scan over inline rows parses almost none of them.
 * @param {string} text
 * @returns {ValueStub | undefined}
 */
function valueStubOfText(text) {
    if (text.length >= VALUE_BLOB_THRESHOLD_BYTES || !text.startsWith('{"stub":1,')) {
        return undefined;
    }
    try {
        return parseValueStub(JSON.parse(text));
    } catch {
        return undefined;
    }
}

/**
 * The `values` database of a browser replica or staging namespace: writes go to the
 * row as they do everywhere (the write hook turns a large row into a stub and a blob),
 * and reads answer a stub with the blob it names.
 *
 * @param {SimpleSublevel<ComputedValue, NodeIdentifier>} valuesSublevel
 * @param {BlobsSublevel} blobs
 * @param {AccessTimes} accessTimes
 * @returns {ValuesDatabase}
 */
function makeBlobBackedValuesDatabase(valuesSublevel, blobs, accessTimes) {
    const rows = makeTypedDatabase(valuesSublevel);
    /**
     * The row at `key` read again when it no longer names `sha256`, or `undefined` when
     * it still does, so the blob is missing because it was dropped.
     * @param {NodeIdentifier} key
     * @param {string} sha256
     * @returns {Promise<{ value: ComputedValue | undefined } | undefined>}
     */
    async function replaced(key, sha256) {
        const again = await rows.get(key);
        return parseValueStub(again)?.sha256 === sha256 ? undefined : { value: again };
    }
    /**
     * @param {NodeIdentifier} key
     * @param {ComputedValue | undefined} value
     * @param {number} [rereads] - How many times the row was read again already.
     * @returns {Promise<ComputedValue | undefined>}
     */
    async function resolve(key, value, rereads = 0) {
        const stub = parseValueStub(value);
        if (stub === undefined) {
            return value;
        }
        const blob = await blobs.get(stub.sha256);
        if (blob !== undefined) {
            accessTimes.touch(valueItemName(stub.sha256));
            return blob;
        }
        const newer = rereads < ROW_REREADS ? await replaced(key, stub.sha256) : undefined;
        if (newer !== undefined) {
            return await resolve(key, newer.value, rereads + 1);
        }
        const fetcher = currentValueItemFetcher();
        if (fetcher === undefined) {
            throw new MissingDataError(String(key), stub.sha256, 'value', stub.bytes);
        }
        // Inside a maintenance pass the dropped bytes are read from the cache folder,
        // used, and let go of; they are not written back.
        const fetched = JSON.parse(await fetcher(stub.sha256, stub.bytes, String(key)));
        if (!isComputedValue(fetched)) {
            throw new ValueRowError(`the fetched bytes of the value at '${String(key)}' are not a computed value`);
        }
        return fetched;
    }
    return {
        get: async (key) => await resolve(key, await rows.get(key)),
        getRow: async (key) => {
            const value = await rows.get(key);
            return parseValueStub(value) ?? value;
        },
        noFlushPutStub: async (key, stub) => {
            // The JSON encoding writes exactly the stub's stored text (`valueStubText`).
            const options = { sync: false, keyEncoding: undefined };
            await valuesSublevel.put(key, { stub: 1, sha256: stub.sha256, bytes: stub.bytes }, options);
        },
        droppedStub: async (key) => {
            let value = await rows.get(key);
            for (let rereads = 0; ; rereads += 1) {
                const stub = parseValueStub(value);
                if (stub === undefined) return undefined;
                for await (const found of blobs.keys({ gte: stub.sha256, lte: stub.sha256 })) {
                    if (found === stub.sha256) return undefined;
                }
                const newer = rereads < ROW_REREADS ? await replaced(key, stub.sha256) : undefined;
                if (newer === undefined) return stub;
                value = newer.value;
            }
        },
        put: (key, value) => rows.put(key, value),
        noFlushPut: (key, value) => rows.noFlushPut(key, value),
        del: (key) => rows.del(key),
        noFlushDel: (key) => rows.noFlushDel(key),
        putOp: (key, value) => rows.putOp(key, value),
        delOp: (key) => rows.delOp(key),
        keys: (options) => rows.keys(options),
        entries: async function* entries(options) {
            for await (const [key, value] of rows.entries(options)) {
                const resolved = await resolve(key, value);
                if (resolved !== undefined) {
                    yield [key, resolved];
                }
            }
        },
        clear: (options) => rows.clear(options),
    };
}

/**
 * How a database stores its `values` rows: `makeValuesDatabase` builds the `values`
 * database of one replica or staging namespace. `keepsEveryRow` says that nothing of
 * the database is ever dropped (a Node database), neither a value nor a Journal row,
 * so a reader of its Journal need not look for range stubs (`dropped_rows.js`).
 *
 * @typedef {object} ValueRows
 * @property {(valuesSublevel: SimpleSublevel<ComputedValue, NodeIdentifier>) => ValuesDatabase} makeValuesDatabase
 * @property {boolean} keepsEveryRow
 */

/**
 * The `values` database of a Node replica or staging namespace: every row inline, so no
 * row is ever a dropped stub.
 * @param {SimpleSublevel<ComputedValue, NodeIdentifier>} valuesSublevel
 * @returns {ValuesDatabase}
 */
function makeInlineValuesDatabase(valuesSublevel) {
    const rows = makeTypedDatabase(valuesSublevel);
    return Object.assign(rows, {
        droppedStub: async () => undefined,
        getRow: (/** @type {NodeIdentifier} */ key) => rows.get(key),
        noFlushPutStub: async (/** @type {NodeIdentifier} */ key) => {
            throw new ValueRowError(`a Node database keeps every value inline, so no stub is written at '${String(key)}'`);
        },
    });
}

/**
 * Every row inline: the layout of a Node database.
 * @returns {ValueRows}
 */
function inlineValueRows() {
    return { makeValuesDatabase: (valuesSublevel) => makeInlineValuesDatabase(valuesSublevel), keepsEveryRow: true };
}

/**
 * Large rows as stubs naming the shared `blobs` table: the layout of a browser database.
 * @param {RootLevelType} db
 * @param {AccessTimes} accessTimes - Where reads of blobs are recorded.
 * @returns {ValueRows}
 */
function sharedBlobValueRows(db, accessTimes) {
    /** @type {BlobsSublevel} */
    const blobs = db.sublevel(BLOBS_SUBLEVEL_NAME, { valueEncoding: declaredValueEncodingForSublevelName(BLOBS_SUBLEVEL_NAME) });
    return {
        makeValuesDatabase: (valuesSublevel) => makeBlobBackedValuesDatabase(valuesSublevel, blobs, accessTimes),
        keepsEveryRow: false,
    };
}

module.exports = {
    BLOBS_SUBLEVEL_NAME,
    VALUES_ROW_PREFIXES,
    VALUE_BLOB_THRESHOLD_BYTES,
    MissingDataError,
    inlineValueRows,
    isMissingDataError,
    isValueStub,
    makeMissingDataError,
    parseValueStub,
    sharedBlobValueRows,
    valueStubOfText,
    valueStubText,
};
