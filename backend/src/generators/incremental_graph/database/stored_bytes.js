/**
 * How many bytes a browser database stores (`docs/specs/skrynia-local-storage-limit.md`,
 * "Counting bytes").
 *
 * The count is the sum, over every row outside the root `storage` and `_meta`
 * sublevels (`UNCOUNTED_PREFIXES`), of the row's key bytes and value bytes as stored. A
 * row of the shared `blobs` table is one row, so a blob that stubs in both replicas name
 * counts once. The `storage` sublevel is the count's own bookkeeping:
 *
 * - `storage/total` holds `{ bytes, blobBytes, driftBytes }`, written by the write hook
 *   (`stored_bytes_hook.js`) as the last operation of every batch, so it changes
 *   atomically with the rows it counts;
 * - `storage/size|<key>` holds the size of every row of `RECORDED_ROW_BYTES` or more,
 *   written in the same batch as the row, so overwriting or deleting such a row
 *   subtracts exactly what it held, with no read;
 * - `storage/recount` is present while an operation the hook cannot see (a range
 *   clear) or a failed batch may have left the total wrong.
 *
 * Overwriting or deleting a smaller row subtracts nothing, because its size is not
 * recorded and reading it would cost a read per write. The total therefore never counts
 * fewer bytes than are stored, and counts at most `driftBytes` more: `driftBytes` grows,
 * for every such write, by that key's bytes plus `RECORDED_ROW_BYTES`, a bound on what
 * the row it replaced or deleted could have held. A full recount (`recountStoredBytes`)
 * sets it back to zero; it runs when a database opens with no total, with the recount
 * marker, or with `driftBytes` past `RECOUNT_DRIFT_BYTES` or a twentieth of the total.
 *
 * Every open root database of one Level location shares one `StoredBytesState`
 * (`acquireStoredBytes`), because a browser opens the same IndexedDB database from
 * several places at once and each count must see the others' writes.
 */

/** @typedef {import('./types').RootLevelType} RootLevelType */

/** The root sublevel of the count's own bookkeeping. */
const STORAGE_SUBLEVEL_NAME = 'storage';
const STORAGE_PREFIX = '!' + STORAGE_SUBLEVEL_NAME + '!';
const TOTAL_KEY = STORAGE_PREFIX + 'total';
const RECOUNT_KEY = STORAGE_PREFIX + 'recount';
const SIZE_KEY_PREFIX = STORAGE_PREFIX + 'size|';
const SIZE_KEY_UPPER_BOUND = STORAGE_PREFIX + 'size}';

/**
 * The raw-key prefixes of rows the count leaves out: its own bookkeeping, and the root
 * `_meta` rows (the replica pointer and the mirror marker, which the mirror's own hook
 * deletes inside batches no other hook sees). Together they are a few hundred bytes
 * plus one bookkeeping row per recorded row.
 * @type {ReadonlyArray<string>}
 */
const UNCOUNTED_PREFIXES = Object.freeze([STORAGE_PREFIX, '!_meta!']);

/**
 * @param {string} rawKey
 * @returns {boolean}
 */
function isUncountedKey(rawKey) {
    return UNCOUNTED_PREFIXES.some((prefix) => rawKey.startsWith(prefix));
}

/** The prefix of the shared blob table's raw keys. */
const BLOBS_PREFIX = '!blobs!';

/** Rows of this many bytes or more, key and value together, have their size recorded. */
const RECORDED_ROW_BYTES = 1024;

/** Past this drift bound (or a twentieth of the total, if larger) an open recounts. */
const RECOUNT_DRIFT_BYTES = 16 * 1024 * 1024;

/** How many bookkeeping operations one recount batch writes. */
const RECOUNT_BATCH_SIZE = 4096;

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/**
 * The number of bytes the UTF-8 encoding of `text` takes, as `TextEncoder` writes it
 * (a lone surrogate becomes the three-byte replacement character).
 * @param {string} text
 * @returns {number}
 */
function utf8ByteLength(text) {
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
        const unit = text.charCodeAt(i);
        if (unit < 0x80) {
            bytes += 1;
        } else if (unit < 0x800) {
            bytes += 2;
        } else if (unit >= 0xd800 && unit < 0xdc00 && i + 1 < text.length
            && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) < 0xe000) {
            bytes += 4;
            i += 1;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

/**
 * @param {string | Uint8Array} stored
 * @returns {number}
 */
function storedByteLength(stored) {
    return typeof stored === 'string' ? utf8ByteLength(stored) : stored.byteLength;
}

/**
 * @param {string | Uint8Array} stored
 * @returns {string}
 */
function storedText(stored) {
    return typeof stored === 'string' ? stored : textDecoder.decode(stored);
}

/**
 * @param {string} text
 * @returns {Uint8Array}
 */
function textBytes(text) {
    return textEncoder.encode(text);
}

/**
 * The bookkeeping key recording the size of the row at `rawKey`. The raw key's `!` and
 * `%` are escaped, so the bookkeeping key names no sublevel but `storage`.
 * @param {string} rawKey
 * @returns {string}
 */
function sizeKeyFor(rawKey) {
    return SIZE_KEY_PREFIX + rawKey.replace(/%/g, '%25').replace(/!/g, '%21');
}

/**
 * @param {string} sizeKey
 * @returns {string}
 */
function rawKeyOfSizeKey(sizeKey) {
    return sizeKey.slice(SIZE_KEY_PREFIX.length).replace(/%21/g, '!').replace(/%25/g, '%');
}

/**
 * The counts of one database, shared by every open root database of its location.
 * `sizes` maps each row of `RECORDED_ROW_BYTES` or more to its bytes.
 */
class StoredBytesStateClass {
    /** @type {number} */
    bytes = 0;
    /** @type {number} */
    blobBytes = 0;
    /** @type {number} */
    driftBytes = 0;
    /** @type {Map<string, number>} */
    sizes = new Map();
    /**
     * Whether this count was made at an open whose writes a full storage refused, so
     * the rows' recorded sizes and total may be stale: the next batch written writes
     * the recount marker with it (`stored_bytes_hook.js`), so the next open counts again.
     * @type {boolean}
     */
    recountOwed = false;
    /**
     * The hash each stub row names, by the row's raw key (`stub_index.js`).
     * @type {Map<string, string>}
     */
    stubs = new Map();
    /**
     * How many stub rows name each hash; a hash no row names is absent.
     * @type {Map<string, number>}
     */
    blobRefs = new Map();
    /**
     * The raw keys of `values` rows that look like a stub but do not parse as one, found
     * by the last scan of the rows (`stub_index.js`), each with the hash it still shows
     * whole after the stub prefix. A row that shows one counts as naming that blob, so
     * its blob is kept; a row that shows none may name any blob, so while one is known
     * no blob is deleted by its name.
     * @type {Map<string, string | undefined>}
     */
    damagedStubs = new Map();
    /**
     * The count of writes to value-index rows (`valueIndexWriteCount`) when the blobs no
     * stub names were last deleted, or `undefined` before that: held in memory only.
     * @type {number | undefined}
     */
    blobsCleanAtWrites = undefined;
    /** @type {undefined} */
    __brand = undefined;
}

/** @typedef {StoredBytesStateClass} StoredBytesState */

/**
 * What the count reports.
 * @typedef {object} StoredBytesUsage
 * @property {number} storedBytes - Every byte counted.
 * @property {number} blobBytes - The bytes of the shared `blobs` table.
 * @property {number} floorBytes - The bytes outside the `blobs` table.
 * @property {number} driftBytes - How many bytes `storedBytes` may count beyond what is stored.
 */

/**
 * @param {StoredBytesState} state
 * @returns {StoredBytesUsage}
 */
function usageOf(state) {
    return {
        storedBytes: state.bytes,
        blobBytes: state.blobBytes,
        floorBytes: state.bytes - state.blobBytes,
        driftBytes: state.driftBytes,
    };
}

/**
 * The stored text of the total row.
 * @param {StoredBytesState} state
 * @returns {string}
 */
function totalText(state) {
    return JSON.stringify({ bytes: state.bytes, blobBytes: state.blobBytes, driftBytes: state.driftBytes });
}

/**
 * The total a stored total row holds, if it holds one.
 * @param {unknown} value
 * @returns {{ bytes: number, blobBytes: number, driftBytes: number } | undefined}
 */
function parseTotal(value) {
    if (typeof value !== 'object' || value === null || !('bytes' in value) || !('blobBytes' in value) || !('driftBytes' in value)) {
        return undefined;
    }
    const { bytes, blobBytes, driftBytes } = value;
    if (typeof bytes !== 'number' || typeof blobBytes !== 'number' || typeof driftBytes !== 'number') {
        return undefined;
    }
    return { bytes, blobBytes, driftBytes };
}

/**
 * Whether a total with this drift bound is to be recounted.
 * @param {StoredBytesState} state
 * @returns {boolean}
 */
function driftCallsForRecount(state) {
    return state.driftBytes > Math.max(RECOUNT_DRIFT_BYTES, state.bytes / 20);
}

module.exports = {
    BLOBS_PREFIX,
    RECORDED_ROW_BYTES,
    RECOUNT_BATCH_SIZE,
    RECOUNT_KEY,
    SIZE_KEY_PREFIX,
    SIZE_KEY_UPPER_BOUND,
    STORAGE_PREFIX,
    STORAGE_SUBLEVEL_NAME,
    TOTAL_KEY,
    StoredBytesStateClass,
    driftCallsForRecount,
    isUncountedKey,
    parseTotal,
    rawKeyOfSizeKey,
    sizeKeyFor,
    storedByteLength,
    storedText,
    textBytes,
    totalText,
    usageOf,
    utf8ByteLength,
};
