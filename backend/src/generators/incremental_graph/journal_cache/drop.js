/**
 * Dropping a run of one writer's Journal rows to this browser's cache folder
 * (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first, then drop").
 *
 * The rows are packed into one item (`journal_store/journal_stub.js`), whose hash is
 * its name. Under the exclusive lock the run is checked and packed in each replica;
 * with no lock held the item is uploaded; under the exclusive lock again the run is
 * checked and packed once more, and in one local batch each replica that still holds
 * the same rows replaces them by one range stub, keeping a header stub for every row
 * that is a node's head in either replica. So the rows are deleted only once their
 * exact bytes are confirmed in the cache folder, and a crash leaves either the rows or
 * the stubs, never neither.
 *
 * Each replica keeps its own stubs. Both replicas usually hold the same old rows, so
 * one item and one stub key serve both; a replica that holds other rows, or is at
 * another database version, keeps its rows. A run is dropped only below the last kept
 * row of both replicas (of the active one alone when the next catch-up copies the
 * inactive one whole), so the replica catch-up, which reads and copies only records
 * past the inactive replica's frontier, never meets a row of it: those rows stand for
 * the same records whether a replica holds them as rows or as a stub.
 */

const skrynia = require('../../../skrynia');
const { withJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess } = require('../browser_storage');
const { pinCacheItem } = require('../value_cache');
const { journalStubText, packJournalRowsChecked, rangeStubKey, rangeStubOf } = require('../journal_store');
const { REPLICAS, headerStubs, heldRows, publishedCover, replicaRefusal } = require('./eligibility');

/** @typedef {import('../value_cache').ValueCacheCapabilities} JournalCacheCapabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../database/journal_rows_raw').JournalRowChange} JournalRowChange */
/** @typedef {import('./eligibility').PublishedCover} PublishedCover */
/** @typedef {'x' | 'y'} Replica */
/** @typedef {import('../skrynia_sync').JoinedTransport} JoinedTransport */

/**
 * - `dropped`: the rows are in the cache folder, and the replicas named hold a range
 *   stub in their place;
 * - `refused`: nothing local changed; an uploaded item is garbage for the cache cleanup.
 * @typedef {{ status: 'dropped', replicas: Array<Replica>, sha256: string, bytes: number }
 *   | { status: 'refused', reason: string }} JournalDropOutcome
 */

/**
 * @typedef {object} DropPlan
 * @property {string} packed
 * @property {string} sha256
 * @property {Array<Replica>} replicas
 * @property {Array<JournalRowChange>} changes
 */

/**
 * @param {string} reason
 * @returns {JournalDropOutcome}
 */
function refused(reason) {
    return { status: 'refused', reason };
}

/**
 * Check and pack the run in every replica, and the batch that drops it.
 * @param {RootDatabase} db
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @param {PublishedCover} cover
 * @returns {Promise<DropPlan | { refusal: string }>}
 */
async function planDrop(db, author, from, to, cover) {
    /** @type {string | undefined} */
    let firstRefusal = undefined;
    /** @type {Array<{ replica: Replica, rows: Array<import('../journal_store').PackedRow>, packed: string }>} */
    const held = [];
    for (const replica of REPLICAS) {
        const refusal = await replicaRefusal(db, replica, author, from, to, cover);
        const rows = refusal === undefined ? await heldRows(db, replica, author, from, to) : { refusal };
        if ('refusal' in rows) {
            firstRefusal = firstRefusal ?? rows.refusal;
            continue;
        }
        const packed = packJournalRowsChecked(rows.rows);
        if (packed === undefined) {
            firstRefusal = firstRefusal ?? 'its rows would not unpack to the same rows';
            continue;
        }
        if (held.length === 0 || held[0]?.packed === packed) held.push({ replica, rows: rows.rows, packed });
    }
    const first = held[0];
    if (first === undefined) return { refusal: firstRefusal ?? 'no replica may drop it' };
    const headers = await headerStubs(db, first.rows);
    if ('refusal' in headers) return headers;
    const bytes = skrynia.utf8(first.packed);
    const sha256 = skrynia.sha256Hex(bytes);
    const stubText = journalStubText(rangeStubOf(sha256, bytes.length));
    /** @type {Array<JournalRowChange>} */
    const changes = [];
    for (const { replica, rows } of held) {
        for (const row of rows) {
            changes.push({ replica, key: row.key, text: headers.headers.get(row.key), priorText: row.text });
        }
        changes.push({ replica, key: rangeStubKey(author, from, to), text: stubText, priorText: undefined });
    }
    return { packed: first.packed, sha256, replicas: held.map((h) => h.replica), changes };
}

/**
 * Drop `author`'s Journal rows `from..to` to this browser's cache folder. Throws when
 * the upload cannot be settled (`CacheUnreachableError`), the folder is full
 * (`CacheFolderFullError`) or holds other bytes under the name that could not be
 * replaced (`CacheUploadError`); the rows are then still stored.
 * @param {JournalCacheCapabilities} capabilities
 * @param {string} author
 * @param {bigint} from
 * @param {bigint} to
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened at each step.
 * @param {JoinedTransport} [transport] - A transport the caller keeps open; by default one is opened.
 * @returns {Promise<JournalDropOutcome>}
 */
async function dropJournalRange(capabilities, author, from, to, access = liveDatabaseAccess(capabilities), transport = undefined) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return refused('this is not a browser database');
    return await withJoinedTransport(capabilities, transport, async ({ store, settings, client }) => {
        const cache = settings.cache;
        if (cache === undefined) return refused('this browser has no cache folder yet');
        const cover = publishedCover(await store.readPublished());
        if (cover === undefined) return refused('this device has published nothing yet');
        const picked = await access((db) => planDrop(db, author, from, to, cover));
        if (picked === undefined) return refused('there is no live browser database');
        if ('refusal' in picked) return refused(picked.refusal);
        const release = pinCacheItem(picked.sha256);
        try {
            const folder = skrynia.makeCacheFolder(client, { root: settings.root, device: settings.device, token: cache.token });
            await folder.put(skrynia.utf8(picked.packed));
            const outcome = await access(async (db) => {
                // The published state is read again: a synchronization may have moved it
                // while the upload ran with no lock held.
                const coverNow = publishedCover(await store.readPublished());
                if (coverNow === undefined) return refused('this device has published nothing yet');
                const again = await planDrop(db, author, from, to, coverNow);
                if ('refusal' in again) return refused('it changed while it was uploaded: ' + again.refusal);
                if (again.sha256 !== picked.sha256) return refused('it changed while it was uploaded');
                const storage = db.browserStorage();
                if (storage === undefined) return refused('this is not a browser database');
                await storage.writeJournalRows(again.changes);
                /** @type {JournalDropOutcome} */
                const dropped = { status: 'dropped', replicas: again.replicas, sha256: again.sha256, bytes: skrynia.utf8(again.packed).length };
                return dropped;
            });
            return outcome ?? refused('there is no live browser database');
        } finally {
            release();
        }
    });
}

module.exports = {
    dropJournalRange,
};
