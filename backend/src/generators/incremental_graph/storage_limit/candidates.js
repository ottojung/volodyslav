/**
 * Everything a drop pass may try to drop, of every kind, with its size
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped").
 *
 * - **Values:** every blob stored locally that some row names, except blobs a row of
 *   which stays on the device whatever the limit (a merge node's, a value the entry
 *   save reads, a row of the synchronization staging namespace). Whether the rest are
 *   synced is checked by `dropBlob` itself, in score order, so a pass checks only as
 *   many as it tries.
 * - **Journal runs:** the runs `journalDropCandidates` offers, named by writer and first
 *   coordinate.
 * - **Media:** every file whose contents this device stores and whose manifest is on
 *   vau.place.
 *
 * The access table is read in the same step as the values, under the exclusive lock.
 */

const { accessTimes, deserializeNodeKey } = require('../database');
const { journalDropCandidates } = require('../journal_cache');
const { mediaDoneName } = require('../skrynia_sync');
const { mediaItemNameOf } = require('../value_cache');

/** @typedef {import('./order').Candidate} Candidate */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../database/access_times').StoredAccessTimes} StoredAccessTimes */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../value_cache').KeptLocal} KeptLocal */
/** @typedef {import('../value_cache/media').MediaCacheCapabilities} StorageLimitCapabilities */
/** @typedef {import('../value_cache').DropShared} DropShared */
/** @typedef {import('../value_cache').BlobIndex} BlobIndex */
/** @typedef {import('../database/stored_bytes_open').BrowserStorage} BrowserStorage */

/**
 * @typedef {object} Gathered
 * @property {Array<Candidate>} candidates
 * @property {StoredAccessTimes} stored - What the access table holds.
 */

/**
 * Whether some row naming a blob keeps it on this device.
 * @param {RootDatabase} db
 * @param {BrowserStorage} storage
 * @param {ReadonlyArray<BlobNamingRow>} rows
 * @param {KeptLocal} keptLocal
 * @param {BlobIndex} index - Reads each replica's identifier map once.
 * @returns {Promise<boolean>}
 */
async function keptOnDevice(db, storage, rows, keptLocal, index) {
    for (const row of rows) {
        if (row.namespace === 'sync_staging') return true;
        const nodeKey = (await index.idToKey(db, storage, row.namespace)).get(row.identifier);
        if (nodeKey === undefined || keptLocal(deserializeNodeKey(nodeKey)) !== undefined) return true;
    }
    return false;
}

/**
 * The value candidates and the access table, read under the exclusive lock.
 * @param {ExclusiveDatabase} access
 * @param {KeptLocal} keptLocal
 * @param {BlobIndex} index
 * @returns {Promise<{ values: Array<Candidate>, stored: StoredAccessTimes } | undefined>}
 */
async function valueCandidates(access, keptLocal, index) {
    return await access(async (db) => {
        const storage = db.browserStorage();
        if (storage === undefined) return undefined;
        const stored = await storage.readAccessTimes();
        // A row that looks like a stub, is none and shows no hash may name any blob, so
        // while one is known no value is offered: the pass logs it
        // (`tidyBeforeCounting`), Settings shows it, and `dropBlob` would refuse each one.
        if (storage.deletesStopped()) return { values: [], stored };
        const byBlob = await index.rowsByBlob(storage);
        /** @type {Array<Candidate>} */
        const values = [];
        for (const [sha256, bytes] of storage.storedBlobs()) {
            const rows = byBlob.get(sha256);
            // A blob no row names is garbage for the local cleanup; one a damaged row
            // shows by its hash stays until that row is mended.
            if (rows === undefined || storage.namedByDamagedRow(sha256)) continue;
            if (await keptOnDevice(db, storage, rows, keptLocal, index)) continue;
            values.push({ kind: 'value', item: accessTimes.valueItemName(sha256), bytes, sha256 });
        }
        return { values, stored };
    });
}

/**
 * Media files whose contents may be dropped.
 * @param {StorageLimitCapabilities} capabilities
 * @param {import('../skrynia_sync').JoinedTransport} transport
 * @returns {Promise<Array<Candidate>>}
 */
async function mediaCandidates(capabilities, { store, settings }) {
    const library = capabilities.mediaLibrary;
    const sizeOf = library.storedContentBytes;
    if (sizeOf === undefined || library.dropContents === undefined) return [];
    const items = await library.list();
    /** @type {Array<Candidate>} */
    const media = [];
    for (const item of items) {
        const bytes = sizeOf(item);
        if (bytes === undefined || await store.readValue(mediaDoneName(settings, item)) !== true) continue;
        const path = [item.month, item.day, item.eventId, item.filename].join('/');
        media.push({ kind: 'media', item: mediaItemNameOf(item), bytes, path });
    }
    return media;
}

/**
 * Every candidate of every kind, and the access table.
 * @param {StorageLimitCapabilities} capabilities
 * @param {KeptLocal} keptLocal
 * @param {ExclusiveDatabase} access
 * @param {DropShared} shared - The pass's transport and what it has read of the value rows.
 * @returns {Promise<Gathered | undefined>} - `undefined` when there is no browser database.
 */
async function gatherCandidates(capabilities, keptLocal, access, shared) {
    const local = await valueCandidates(access, keptLocal, shared.index);
    if (local === undefined) return undefined;
    /** @type {Array<Candidate>} */
    const journal = (await journalDropCandidates(capabilities, access, shared.transport)).map((run) => ({
        kind: 'journal', item: accessTimes.journalItemName(run.author, run.from), bytes: run.bytes,
        author: run.author, from: run.from, to: run.to,
    }));
    return { candidates: [...local.values, ...journal, ...await mediaCandidates(capabilities, shared.transport)], stored: local.stored };
}

module.exports = {
    gatherCandidates,
};
