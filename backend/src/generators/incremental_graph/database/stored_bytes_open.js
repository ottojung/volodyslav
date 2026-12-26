/**
 * The stored-byte count of an open browser database, shared by every root database
 * open on the same Level location (`stored_bytes.js`), and the cleanup of blobs no stub
 * names (`docs/specs/skrynia-local-storage-limit.md`, "Cleaning up").
 */

const { VALUES_ROW_PREFIXES, BLOBS_SUBLEVEL_NAME, VALUE_BLOB_THRESHOLD_BYTES, valueStubOfText } = require('./value_blobs');
const { driftCallsForRecount, storedText, usageOf } = require('./stored_bytes');
const { installStoredBytesCounting, requireState } = require('./stored_bytes_hook');
const { loadStoredBytes, rawKeys, rawRows, recountStoredBytes } = require('./stored_bytes_recount');

/** @typedef {import('./types').RootLevelType} RootLevelType */
/** @typedef {import('./stored_bytes').StoredBytesState} StoredBytesState */
/** @typedef {import('./stored_bytes').StoredBytesUsage} StoredBytesUsage */
/** @typedef {import('./stored_bytes_hook').StoredBytesCounting} StoredBytesCounting */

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

    /**
     * @param {RootLevelType} db
     * @param {StoredBytesCounting} counting
     */
    constructor(db, counting) {
        this.db = db;
        this.counting = counting;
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
            entry = { holders: 0, ready: loadStoredBytes(this.db, this.counting.rawBatch) };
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
     * namespace names, then recount if the count has drifted past its bound. The caller
     * holds the exclusive ("holiday") lock, so no write can name a blob between the scan
     * and the delete.
     * @returns {Promise<{ removedBlobs: number }>}
     */
    async collectUnusedBlobs() {
        /** @type {Set<string>} */
        const named = new Set();
        for (const prefix of VALUES_ROW_PREFIXES) {
            const upper = prefix.slice(0, -1) + '"';
            for await (const [, value] of rawRows(this.db, { gte: prefix, lt: upper })) {
                const stub = value.byteLength < VALUE_BLOB_THRESHOLD_BYTES ? valueStubOfText(storedText(value)) : undefined;
                if (stub !== undefined) {
                    named.add(stub.sha256);
                }
            }
        }
        const blobsPrefix = '!' + BLOBS_SUBLEVEL_NAME + '!';
        /** @type {string[]} */
        const unused = [];
        for await (const key of rawKeys(this.db, { gte: blobsPrefix, lt: '!' + BLOBS_SUBLEVEL_NAME + '"' })) {
            if (!named.has(key.slice(blobsPrefix.length))) {
                unused.push(key);
            }
        }
        for (let start = 0; start < unused.length; start += CLEANUP_BATCH_SIZE) {
            const operations = unused.slice(start, start + CLEANUP_BATCH_SIZE).map((key) => ({ type: 'del', key, keyEncoding: 'utf8' }));
            await Reflect.apply(this.db.batch, this.db, [operations, { keyEncoding: 'utf8' }]);
        }
        const state = requireState(this.counting);
        if (driftCallsForRecount(state)) {
            await recountStoredBytes(this.db, this.counting.rawBatch, state);
        }
        return { removedBlobs: unused.length };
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
 * Install the browser write path on a root Level database, before it opens.
 * @param {RootLevelType} db
 * @returns {BrowserStorage}
 */
function installBrowserStorage(db) {
    return new BrowserStorageClass(db, installStoredBytesCounting(db));
}

module.exports = {
    installBrowserStorage,
};
