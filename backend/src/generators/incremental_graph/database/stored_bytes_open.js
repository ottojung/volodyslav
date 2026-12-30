/**
 * The stored-byte count of an open browser database, shared by every root database
 * open on the same Level location (`stored_bytes.js`), and the cleanup of blobs no stub
 * names (`docs/specs/skrynia-local-storage-limit.md`, "Cleaning up").
 */

const { BLOBS_SUBLEVEL_NAME } = require('./value_blobs');
const { driftCallsForRecount, usageOf } = require('./stored_bytes');
const { installStoredBytesCounting, requireState, valueIndexWriteCount } = require('./stored_bytes_hook');
const { loadStoredBytes, rawKeys, rawRows, recountStoredBytes } = require('./stored_bytes_recount');
const { BLOBS_PREFIX } = require('./stored_bytes');
const { FETCHED_PREFIX, USED_PREFIX, parseAccessRows } = require('./access_times');
const blobRows = require('./value_blob_rows');
const journalRows = require('./journal_rows_raw');
const { deletesStopped, namedByDamagedRow, rebuildStubIndex } = require('./stub_index');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./journal_rows_raw').JournalRowChange} JournalRowChange */
/** @typedef {import('./stored_bytes').StoredBytesState} StoredBytesState */
/** @typedef {import('./stored_bytes').StoredBytesUsage} StoredBytesUsage */
/** @typedef {import('./stored_bytes_hook').StoredBytesCounting} StoredBytesCounting */
/** @typedef {import('./value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('./access_times').AccessTimes} AccessTimes */
/** @typedef {import('./access_times').AccessRowOperation} AccessRowOperation */
/** @typedef {import('./access_times').StoredAccessTimes} StoredAccessTimes */

const textDecoder = new TextDecoder();

/**
 * What one collection of unused blobs did: how many it deleted and index rows it
 * mended, the damaged stub rows its scan found (none when it did not scan), and whether
 * one of them shows no hash, so nothing is deleted (`deletesStopped`).
 * @typedef {{ removedBlobs: number, indexChanged: number, damagedRows: Array<string>, deletesStopped: boolean }} CollectedBlobs
 */

/** How many blob deletes one cleanup batch writes. */
const CLEANUP_BATCH_SIZE = 4096;

/**
 * The count of each Level location some open root database holds, with how many hold it.
 * An entry is dropped when the last of them closes, so the next open reads the count
 * from disk.
 * @type {Map<string, { holders: number, ready: Promise<StoredBytesState> }>}
 */
const openCounts = new Map();

/**
 * @param {string} location
 */
function releaseLocation(location) {
    const entry = openCounts.get(location);
    if (entry === undefined) {
        return;
    }
    entry.holders -= 1;
    if (entry.holders <= 0) {
        openCounts.delete(location);
    }
}

/**
 * The browser write path and stored-byte count of one open root Level database.
 */
class BrowserStorageClass {
    /** @type {RootLevelType} */
    db;
    /** @type {StoredBytesCounting} */
    counting;
    /** @type {boolean} */
    attached = false;
    /** @type {AccessTimes} */
    accessTimes;

    /**
     * @param {RootLevelType} db
     * @param {StoredBytesCounting} counting
     * @param {AccessTimes} accessTimes
     */
    constructor(db, counting, accessTimes) {
        this.db = db;
        this.counting = counting;
        this.accessTimes = accessTimes;
    }

    /**
     * Load the shared count. Call once, after the Level database opens and before it
     * is written.
     * @returns {Promise<void>}
     */
    async attach() {
        const location = this.db.location;
        let entry = openCounts.get(location);
        if (entry === undefined) {
            entry = { holders: 0, ready: loadCount(this.db, this.counting) };
            openCounts.set(location, entry);
        }
        entry.holders += 1;
        this.attached = true;
        try {
            this.counting.state = await entry.ready;
        } catch (error) {
            this.detach();
            throw error;
        }
    }

    /** Let go of the shared count. Call when the database closes. */
    detach() {
        if (this.attached) {
            this.attached = false;
            releaseLocation(this.db.location);
        }
    }

    /** @returns {StoredBytesUsage} */
    usage() {
        return usageOf(requireState(this.counting));
    }

    /**
     * Delete every blob that no stub in either replica or in the synchronization staging
     * namespace names, then recount if the count has drifted past its bound. The write
     * hook already deletes a blob in the batch that takes its last name away
     * (`stub_index.js`), so this is the safety net: it scans every stub row, mends the
     * index from the scan (logged by the caller through `indexChanged`) and deletes what
     * the index missed. The caller holds the exclusive ("holiday") lock, so no write can
     * name a blob between the scan and the delete. The rows the scan finds looking like a
     * stub without parsing as one are answered in `damagedRows`, for the caller to log as
     * a bug: one that still shows a whole hash names that blob, which is kept; one that
     * shows none may name any blob, so then nothing is deleted (`deletesStopped`).
     * @returns {Promise<CollectedBlobs>}
     */
    async collectUnusedBlobs() {
        const writes = valueIndexWriteCount();
        const state = requireState(this.counting);
        const { changed, damaged } = await rebuildStubIndex(this.db, this.counting.rawBatch, state, this.counting.version);
        if (deletesStopped(state)) {
            state.blobsCleanAtWrites = writes;
            return { removedBlobs: 0, indexChanged: changed, damagedRows: damaged, deletesStopped: true };
        }
        const blobsPrefix = '!' + BLOBS_SUBLEVEL_NAME + '!';
        /** @type {string[]} */
        const unused = [];
        for await (const key of rawKeys(this.db, { gte: blobsPrefix, lt: '!' + BLOBS_SUBLEVEL_NAME + '"' })) {
            if (!state.blobRefs.has(key.slice(blobsPrefix.length))) {
                unused.push(key);
            }
        }
        for (let start = 0; start < unused.length; start += CLEANUP_BATCH_SIZE) {
            const operations = unused.slice(start, start + CLEANUP_BATCH_SIZE).map((key) => ({ type: 'del', key, keyEncoding: 'utf8' }));
            await Reflect.apply(this.db.batch, this.db, [operations, { keyEncoding: 'utf8' }]);
        }
        state.blobsCleanAtWrites = writes;
        if (driftCallsForRecount(state)) {
            await recountStoredBytes(this.db, this.counting.rawBatch, state);
        }
        return { removedBlobs: unused.length, indexChanged: changed, damagedRows: damaged, deletesStopped: false };
    }

    /**
     * `collectUnusedBlobs`, unless no `values` row and no replica's `global` row was
     * written since it last ran on this database (in this process), so that nothing can
     * have become garbage since. A drop pass, the storage report and the engine's tick
     * run it, so the counted total never holds garbage for long and the totals Settings
     * shows hold none. The caller holds the exclusive ("holiday") lock.
     * @returns {Promise<CollectedBlobs>}
     */
    async collectUnusedBlobsIfWritten() {
        const state = requireState(this.counting);
        if (state.blobsCleanAtWrites === valueIndexWriteCount()) {
            // Nothing was scanned, so nothing new is told: the last scan's rows were.
            return { removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: deletesStopped(state) };
        }
        return await this.collectUnusedBlobs();
    }

    /**
     * The `values` rows that the last scan found looking like a stub without parsing as
     * one (`stub_index.js`).
     * @returns {Array<string>}
     */
    damagedStubRows() {
        return [...requireState(this.counting).damagedStubs.keys()];
    }

    /**
     * Whether the last scan found a damaged stub row that shows no hash: while one is
     * known, no blob is deleted by its name, locally or in the cache folder.
     * @returns {boolean}
     */
    deletesStopped() {
        return deletesStopped(requireState(this.counting));
    }

    /**
     * Whether a damaged stub row the last scan found shows the hash `sha256`: that blob
     * is kept, locally and in the cache folder, until the row is mended.
     * @param {string} sha256
     * @returns {boolean}
     */
    namedByDamagedRow(sha256) {
        return namedByDamagedRow(requireState(this.counting), sha256);
    }

    /**
     * The `values` rows of both replicas and the staging namespace that are stubs
     * naming the blob of hash `sha256`.
     * @param {string} sha256
     * @returns {Promise<Array<BlobNamingRow>>}
     */
    async valueRowsNamingBlob(sha256) {
        return await blobRows.valueRowsNamingBlob(this.db, sha256);
    }

    /**
     * Every `values` row of both replicas and the staging namespace that is a stub,
     * grouped by the blob it names.
     * @returns {Promise<Map<string, Array<BlobNamingRow>>>}
     */
    async valueRowsByBlob() {
        return await blobRows.valueRowsByBlob(this.db);
    }

    /**
     * A count that moves with every write to a `values` row or a replica's `global`
     * row, in any browser database of this process: what `valueRowsByBlob` and the
     * identifier maps answered stays true while it stands still.
     * @returns {number}
     */
    valueIndexWriteCount() {
        return valueIndexWriteCount();
    }

    /**
     * Whether some stub row names the blob of hash `sha256`, its bytes stored or dropped,
     * as the write hook's index says, without reading the database.
     * @param {string} sha256
     * @returns {boolean}
     */
    blobIsNamed(sha256) {
        return requireState(this.counting).blobRefs.has(sha256);
    }

    /**
     * Every blob a stub names, with its size, stored locally or dropped. `onDamaged`,
     * when given, is told of every row that starts like a stub and does not parse as
     * one, with the hash it still shows: one that shows none may name any blob.
     * @param {import('./value_blob_rows').OnDamagedRow} [onDamaged]
     * @returns {Promise<Map<string, number>>}
     */
    async namedValueBlobs(onDamaged) {
        return await blobRows.namedValueBlobs(this.db, onDamaged);
    }

    /**
     * The stored text of a blob, or `undefined` when it is dropped or unknown.
     * @param {string} sha256
     * @returns {Promise<string | undefined>}
     */
    async readLocalBlob(sha256) {
        return await blobRows.readLocalBlob(this.db, sha256);
    }

    /**
     * Drop a blob locally: delete its row in one batch. The caller holds the exclusive
     * ("holiday") lock and has confirmed its bytes in the cache folder. While the last
     * scan knows of a damaged stub row that shows no hash (`deletesStopped`), which may
     * name this very blob, or of one that shows this blob's hash, nothing is deleted and
     * the answer is `false`.
     * @param {string} sha256
     * @returns {Promise<boolean>} - Whether the row was deleted.
     */
    async deleteLocalBlob(sha256) {
        const state = requireState(this.counting);
        if (deletesStopped(state) || namedByDamagedRow(state, sha256)) return false;
        await blobRows.deleteLocalBlob(this.db, sha256);
        return true;
    }

    /**
     * Put a fetched or rebuilt blob back, checked against its hash.
     * @param {string} sha256
     * @param {string} text
     * @returns {Promise<void>}
     */
    async restoreLocalBlob(sha256, text) {
        await blobRows.restoreLocalBlob(this.db, sha256, text);
    }

    /**
     * Replace Journal rows by rows that stand for the same records, in one batch, with
     * exact byte counting (`journal_rows_raw.js`). The caller holds the exclusive
     * ("holiday") lock.
     * @param {ReadonlyArray<JournalRowChange>} changes
     * @returns {Promise<void>}
     */
    async writeJournalRows(changes) {
        await journalRows.writeJournalRows(this.db, changes);
    }

    /**
     * Every range stub of both replicas' Journals, as stored.
     * @returns {AsyncGenerator<{ replica: 'x' | 'y', key: string, text: string }>}
     */
    rangeStubRows() {
        return journalRows.rangeStubRows(this.db);
    }

    /**
     * Every blob stored locally, with the bytes its row takes. Every blob row's size is
     * recorded in memory (it is over 1 KiB), so this reads nothing.
     * @returns {Map<string, number>}
     */
    storedBlobs() {
        /** @type {Map<string, number>} */
        const blobs = new Map();
        for (const [rawKey, size] of requireState(this.counting).sizes) {
            if (rawKey.startsWith(BLOBS_PREFIX)) blobs.set(rawKey.slice(BLOBS_PREFIX.length), size);
        }
        return blobs;
    }

    /**
     * What the access table holds (`access_times.js`).
     * @returns {Promise<StoredAccessTimes>}
     */
    async readAccessTimes() {
        /** @type {Array<[string, string]>} */
        const rows = [];
        for (const prefix of [USED_PREFIX, FETCHED_PREFIX]) {
            for await (const [key, bytes] of rawRows(this.db, { gte: prefix, lt: prefix.slice(0, -1) + '}' })) {
                rows.push([key, textDecoder.decode(bytes)]);
            }
        }
        return parseAccessRows(rows);
    }

    /**
     * Write rows of the access table, together with every time not yet written out.
     * @param {ReadonlyArray<AccessRowOperation>} operations
     * @returns {Promise<void>}
     */
    async writeAccessRows(operations) {
        const all = [...operations, ...this.accessTimes.takeWrites()];
        if (all.length === 0) return;
        await Reflect.apply(this.db.batch, this.db, [all, { keyEncoding: 'utf8' }]);
    }

    /**
     * Count every row again and replace the count with the result.
     * @returns {Promise<void>}
     */
    async recount() {
        await recountStoredBytes(this.db, this.counting.rawBatch, requireState(this.counting));
    }
}

/** @typedef {BrowserStorageClass} BrowserStorage */

/**
 * Load the count of a database that opens, and the index of which blob each stub row
 * names, checked against the rows (`stub_index.js`). The check reads every `values`
 * row once: about 20 ms for 6,000 rows and 140 ms for 60,000 on Node's Level in the
 * test round of Dec 27, on top of reading the index and size rows. What either mends
 * is written as far as the storage lets it: a full storage leaves the count and the
 * index in memory, and the next open mends them again, so an open never fails on one.
 * @param {RootLevelType} db
 * @param {StoredBytesCounting} counting
 * @returns {Promise<StoredBytesState>}
 */
async function loadCount(db, counting) {
    const state = await loadStoredBytes(db, counting.rawBatch);
    await rebuildStubIndex(db, counting.rawBatch, state, counting.version, { asFarAsStored: true });
    return state;
}

/**
 * Install the browser write path on a root Level database, before it opens.
 * @param {RootLevelType} db
 * @param {AccessTimes} accessTimes - The engine's access times.
 * @param {string} version - The running app version.
 * @returns {BrowserStorage}
 */
function installBrowserStorage(db, accessTimes, version) {
    return new BrowserStorageClass(db, installStoredBytesCounting(db, accessTimes, version), accessTimes);
}

module.exports = {
    installBrowserStorage,
};
