/**
 * Which blob each `values` row of a browser database names, kept by the write hook so
 * that a blob is deleted in the batch that takes away its last name
 * (`docs/specs/skrynia-local-storage-limit.md`, "Where the bytes live locally",
 * "Cleaning up").
 *
 * The index is part of the count's own bookkeeping, in the uncounted `storage`
 * sublevel: `storage/stub|<key>` holds the hash that the stub row at raw key `<key>`
 * names, written in the same batch as the row, and `storage/stubs-indexed` holds the
 * app version that last mended the index after checking it against the rows. In memory it is shared,
 * like the count, by every open root database of one location
 * (`StoredBytesState.stubs`), together with how many rows name each hash
 * (`StoredBytesState.blobRefs`). A blob that a stub names is referenced whether its
 * bytes are stored or dropped.
 *
 * The index rows are never trusted on their own: every load of the count (the first
 * open of a location in a process) checks them against one scan of the `values` rows
 * and mends what differs, before anything deletes a blob by them. A wrong index would
 * delete a blob a row still names, and it goes wrong when a version without the index
 * writes stubs (a rollback), when a crash falls between a range clear and the batch
 * that takes the cleared rows out of it, or when a row is damaged (the test round of
 * Dec 27). The full cleanup of blobs no stub names (`collectUnusedBlobs`) rebuilds the
 * index from the same scan.
 */

const { VALUE_BLOB_THRESHOLD_BYTES, valueStubOfText } = require('./value_blobs');
const { BLOBS_PREFIX, STORAGE_PREFIX, storedByteLength, storedText } = require('./stored_bytes');
const { rawRows } = require('./stored_bytes_recount');
const { stubRows, valuesRowKey } = require('./value_blob_rows');
const { isStorageFullError } = require('../../../storage_full');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./stored_bytes').StoredBytesState} StoredBytesState */
/** @typedef {(operations: Array<Record<string, unknown>>) => Promise<void>} RawBatch */

const STUB_INDEX_PREFIX = STORAGE_PREFIX + 'stub|';
const STUB_INDEX_UPPER_BOUND = STORAGE_PREFIX + 'stub}';
const STUBS_INDEXED_KEY = STORAGE_PREFIX + 'stubs-indexed';

/** A stub's stored text is at most this long: `{"stub":1,"sha256":"<64>","bytes":<16 digits>}` is 111 bytes. */
const MAX_STUB_TEXT_BYTES = 128;

/** How many index rows one batch of a rebuild writes. */
const INDEX_BATCH_SIZE = 4096;

/**
 * @param {string} rawKey
 * @returns {string}
 */
function stubIndexKeyFor(rawKey) {
    return STUB_INDEX_PREFIX + rawKey.replace(/%/g, '%25').replace(/!/g, '%21');
}

/**
 * @param {string} indexKey
 * @returns {string}
 */
function rawKeyOfStubIndexKey(indexKey) {
    return indexKey.slice(STUB_INDEX_PREFIX.length).replace(/%21/g, '!').replace(/%25/g, '%');
}

/**
 * The hash a `values` row stored as `stored` names, when it is a stub.
 * @param {string | Uint8Array} stored
 * @returns {string | undefined}
 */
function stubHashOfStored(stored) {
    const bytes = storedByteLength(stored);
    if (bytes > MAX_STUB_TEXT_BYTES || bytes >= VALUE_BLOB_THRESHOLD_BYTES) return undefined;
    return valueStubOfText(storedText(stored))?.sha256;
}

/**
 * Record in memory that the row at `rawKey` names `sha256` (or nothing), and answer
 * the hash it named before when no row names that one any more.
 * @param {StoredBytesState} state
 * @param {string} rawKey
 * @param {string | undefined} sha256
 * @returns {string | undefined}
 */
function setInMemory(state, rawKey, sha256) {
    const prior = state.stubs.get(rawKey);
    if (prior === sha256) return undefined;
    if (sha256 === undefined) {
        state.stubs.delete(rawKey);
    } else {
        state.stubs.set(rawKey, sha256);
        state.blobRefs.set(sha256, (state.blobRefs.get(sha256) ?? 0) + 1);
    }
    if (prior === undefined) return undefined;
    const left = (state.blobRefs.get(prior) ?? 1) - 1;
    if (left > 0) {
        state.blobRefs.set(prior, left);
        return undefined;
    }
    state.blobRefs.delete(prior);
    return prior;
}

/**
 * Record that the row at `rawKey` names `sha256` (or nothing), in memory and, through
 * `add`, in the batch that writes the row. Answers the hash the row named before when
 * no row names it any more.
 * @param {StoredBytesState} state
 * @param {string} rawKey
 * @param {string | undefined} sha256
 * @param {(extra: Record<string, unknown>) => void} add
 * @param {Map<string, string | undefined> | undefined} priorStubs - Where a batch keeps what each row named before it, to take it back.
 * @returns {string | undefined}
 */
function nameBlob(state, rawKey, sha256, add, priorStubs) {
    const prior = state.stubs.get(rawKey);
    if (prior === sha256) return undefined;
    if (priorStubs !== undefined && !priorStubs.has(rawKey)) priorStubs.set(rawKey, prior);
    if (sha256 === undefined) {
        add({ type: 'del', key: stubIndexKeyFor(rawKey), keyEncoding: 'utf8' });
    } else {
        add({ type: 'put', key: stubIndexKeyFor(rawKey), value: sha256, keyEncoding: 'utf8', valueEncoding: 'utf8' });
    }
    return setInMemory(state, rawKey, sha256);
}

/**
 * Put back in memory what a failed batch changed in the index.
 * @param {StoredBytesState} state
 * @param {Map<string, string | undefined>} priorStubs
 */
function takeBackStubs(state, priorStubs) {
    for (const [rawKey, prior] of priorStubs) setInMemory(state, rawKey, prior);
}

/**
 * Whether the last scan found a damaged stub row that shows no hash: such a row may
 * name any blob, so no blob is deleted by its name while one is known.
 * @param {StoredBytesState} state
 * @returns {boolean}
 */
function deletesStopped(state) {
    for (const sha256 of state.damagedStubs.values()) if (sha256 === undefined) return true;
    return false;
}

/**
 * Whether a damaged stub row the last scan found shows the hash `sha256`: that blob is
 * kept, locally and in the cache folder, until the row is mended.
 * @param {StoredBytesState} state
 * @param {string} sha256
 * @returns {boolean}
 */
function namedByDamagedRow(state, sha256) {
    for (const shown of state.damagedStubs.values()) if (shown === sha256) return true;
    return false;
}

/**
 * The raw keys of the stored blobs among `released` that no row names now.
 * @param {StoredBytesState} state
 * @param {Iterable<string>} released
 * @returns {Array<string>}
 */
function unnamedStoredBlobKeys(state, released) {
    /** @type {Array<string>} */
    const keys = [];
    // A damaged stub row that shows no hash may name any blob, so none is deleted while
    // one is known. One that shows a hash names that blob in `blobRefs`.
    if (deletesStopped(state)) return keys;
    for (const sha256 of released) {
        const key = BLOBS_PREFIX + sha256;
        if (!state.blobRefs.has(sha256) && state.sizes.has(key)) keys.push(key);
    }
    return keys;
}

/**
 * Take the rows a range clear removed out of the index in memory, and answer the
 * operations that remove their index rows and the blobs no row names any more. When the
 * clear removed the index itself (a clear of the whole database), the index is emptied
 * and `rebuild` is set: the caller indexes the database again.
 * @param {StoredBytesState} state
 * @param {ReadonlyArray<string>} noticed - The keys of the cleared range that `isIndexedKey` picked.
 * @returns {{ operations: Array<Record<string, unknown>>, rebuild: boolean }}
 */
function afterClear(state, noticed) {
    if (noticed.includes(STUBS_INDEXED_KEY)) {
        state.stubs.clear();
        state.blobRefs.clear();
        return { operations: [], rebuild: true };
    }
    /** @type {Array<Record<string, unknown>>} */
    const operations = [];
    /** @type {Array<string>} */
    const released = [];
    for (const rawKey of noticed) {
        const sha256 = setInMemory(state, rawKey, undefined);
        operations.push({ type: 'del', key: stubIndexKeyFor(rawKey), keyEncoding: 'utf8' });
        if (sha256 !== undefined) released.push(sha256);
    }
    for (const key of unnamedStoredBlobKeys(state, released)) operations.push({ type: 'del', key, keyEncoding: 'utf8' });
    return { operations, rebuild: false };
}

/**
 * Whether a clear that removes the row at `rawKey` changes the index.
 * @param {StoredBytesState} state
 * @param {string} rawKey
 * @returns {boolean}
 */
function isIndexedKey(state, rawKey) {
    return rawKey === STUBS_INDEXED_KEY || state.stubs.has(rawKey);
}

/**
 * Write the mended index rows, then the marker of the version that indexed them.
 * @param {RootLevelType} db
 * @param {RawBatch} rawBatch
 * @param {Array<Record<string, unknown>>} operations
 * @param {string} version
 * @returns {Promise<void>}
 */
async function writeIndexRows(db, rawBatch, operations, version) {
    for (let start = 0; start < operations.length; start += INDEX_BATCH_SIZE) {
        await rawBatch(operations.slice(start, start + INDEX_BATCH_SIZE));
    }
    let marked = false;
    for await (const [key, value] of rawRows(db, { gte: STUBS_INDEXED_KEY, lte: STUBS_INDEXED_KEY })) {
        if (key === STUBS_INDEXED_KEY && storedText(value) === version) marked = true;
    }
    if (!marked) {
        await rawBatch([{ type: 'put', key: STUBS_INDEXED_KEY, value: version, keyEncoding: 'utf8', valueEncoding: 'utf8' }]);
    }
}

/**
 * Index the stub rows the database holds now: scan them, write the index rows that
 * differ from them and, when it holds another version, the marker, and replace the
 * index in memory. The caller holds the database so that nothing writes a `values` row
 * meanwhile (it is opening, or the caller holds the exclusive lock).
 *
 * A row that looks like a stub and does not parse as one (`stubRows`) is kept in
 * `state.damagedStubs`. When it still shows a whole hash after the stub prefix, and that
 * hash is known to name a blob (one stored locally, or the one the row's own index row,
 * written with the row, names: a dropped blob, kept in the cache folder), it counts in
 * memory as naming that blob, so that blob stays and every other delete goes on. A
 * hash that is neither may be the row's damage, and the blob the row named, which
 * nothing else names, would go: such a row counts as showing none. When it shows
 * none, it may name any blob and nothing tells which, so while one is kept no blob is
 * deleted by its name (`deletesStopped`). The index row of a damaged row is neither
 * written nor deleted, the one witness of what the row named. The next scan that
 * finds none lifts that; mending the row (`value_cache/mend.js`) writes it again from
 * its record.
 * With `asFarAsStored`, as a database opens, a full storage that refuses the mended
 * index rows leaves them as they are on disk: the index in memory is the one the rows
 * give all the same, and the next open mends the rows again
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch").
 * @param {RootLevelType} db
 * @param {RawBatch} rawBatch
 * @param {StoredBytesState} state
 * @param {string} version - The running app version, for the marker.
 * @param {{ asFarAsStored?: boolean }} [options]
 * @returns {Promise<{ changed: number, damaged: Array<string> }>}
 */
async function rebuildStubIndex(db, rawBatch, state, version, options = {}) {
    /** @type {Map<string, string>} */
    const found = new Map();
    /** @type {Map<string, string | undefined>} */
    const damaged = new Map();
    /** @type {import('./value_blob_rows').OnDamagedRow} */
    const onDamaged = (rawKey, sha256) => {
        damaged.set(rawKey, sha256);
    };
    for await (const row of stubRows(db, onDamaged)) {
        found.set(valuesRowKey(row.namespace, row.identifier), row.stub.sha256);
    }
    /** @type {Map<string, { indexKey: string, sha256: string }>} */
    const indexed = new Map();
    for await (const [indexKey, value] of rawRows(db, { gte: STUB_INDEX_PREFIX, lt: STUB_INDEX_UPPER_BOUND })) {
        indexed.set(rawKeyOfStubIndexKey(indexKey), { indexKey, sha256: storedText(value) });
    }
    for (const [rawKey, sha256] of damaged) {
        if (sha256 === undefined) continue;
        if (indexed.get(rawKey)?.sha256 === sha256 || state.sizes.has(BLOBS_PREFIX + sha256)) found.set(rawKey, sha256);
        else damaged.set(rawKey, undefined);
    }
    state.damagedStubs = damaged;
    /** @type {Array<Record<string, unknown>>} */
    const operations = [];
    /** @type {Set<string>} */
    const onDisk = new Set();
    for (const [rawKey, { indexKey, sha256 }] of indexed) {
        if (found.get(rawKey) === sha256) onDisk.add(rawKey);
        else if (!found.has(rawKey) && !damaged.has(rawKey)) operations.push({ type: 'del', key: indexKey, keyEncoding: 'utf8' });
    }
    for (const [rawKey, sha256] of found) {
        if (!onDisk.has(rawKey) && !damaged.has(rawKey)) {
            operations.push({ type: 'put', key: stubIndexKeyFor(rawKey), value: sha256, keyEncoding: 'utf8', valueEncoding: 'utf8' });
        }
    }
    // An index that matches the rows is left as it is, mark included: opening a database
    // writes nothing then, so the build of the data's version opens also when the
    // browser's storage is full, whichever build opened it last
    // (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch").
    if (operations.length > 0) {
        await writeIndexRows(db, rawBatch, operations, version).catch((error) => {
            if (options.asFarAsStored !== true || !isStorageFullError(error)) throw error;
        });
    }
    state.stubs.clear();
    state.blobRefs.clear();
    for (const [rawKey, sha256] of found) setInMemory(state, rawKey, sha256);
    return { changed: operations.length, damaged: [...damaged.keys()] };
}

module.exports = {
    STUBS_INDEXED_KEY,
    afterClear,
    deletesStopped,
    isIndexedKey,
    nameBlob,
    namedByDamagedRow,
    rebuildStubIndex,
    stubHashOfStored,
    takeBackStubs,
    unnamedStoredBlobKeys,
};
