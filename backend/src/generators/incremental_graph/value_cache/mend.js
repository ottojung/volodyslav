/**
 * Mending damaged stub rows (`docs/specs/skrynia-local-storage-limit.md`, "Cleaning up",
 * "When things go wrong"): a `values` row that starts like a stub and does not parse as
 * one is written again from its node's current value record, the way a value whose
 * cache object is lost is rebuilt (`recovery.js`). Settings offers it when the storage
 * report counts such rows.
 *
 * Nothing new is written to a Journal: the row is put back to what the Journal already
 * says, as a projection rebuild would write it. Where each record is, and the write, are
 * done under the exclusive lock, each after a fresh scan of the rows; a record inside a
 * dropped range is fetched with no lock held, from the cache folder or this device's
 * published segments. A row that no record rebuilds (one of the synchronization staging
 * namespace, or of a node with no current value) is left, and counted in `left`.
 */

const { requireComputedValue, stringToNodeIdentifier, valuesRowOfKey } = require('../database');
const { fetchRangeRows, rangesOfJournal, recordRowAt } = require('../journal_store');
const { heldStore, makeCacheItemFetcher, openJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess } = require('../browser_storage');
const { currentValueRecordId, loweredPayloadText } = require('./synced');

/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_store').StoredRange} StoredRange */

/**
 * Where the current value record of one damaged row is.
 * @typedef {{ rawKey: string, replica: 'x' | 'y', identifier: string }
 *   & ({ text: string } | { range: StoredRange, sequence: bigint })} DamagedSource
 */

/**
 * @typedef {object} MendResult
 * @property {number} mended - Rows written again from their records.
 * @property {number} left - Damaged rows still found after the mend.
 */

/**
 * Where the records of the damaged rows are, read after a fresh scan. The caller holds
 * the exclusive lock.
 * @param {RootDatabase} db
 * @returns {Promise<Array<DamagedSource>>}
 */
async function damagedSources(db) {
    const storage = db.browserStorage();
    if (storage === undefined) return [];
    await storage.collectUnusedBlobs();
    /** @type {Array<DamagedSource>} */
    const sources = [];
    for (const rawKey of storage.damagedStubRows()) {
        const row = valuesRowOfKey(rawKey);
        if (row === undefined || row.namespace === 'sync_staging') continue;
        const replica = row.namespace;
        const nodeKey = (await db.loadIdentifierLookupForReplica(replica)).idToKey.get(row.identifier);
        if (nodeKey === undefined) continue;
        const journal = db.schemaStorageForReplica(replica).journal;
        const id = await currentValueRecordId(journal, String(nodeKey));
        if (id === undefined) continue;
        const found = await recordRowAt(rangesOfJournal(journal), id.author, id.sequence);
        const base = { rawKey, replica, identifier: row.identifier };
        if (found.status === 'record') sources.push({ ...base, text: found.text });
        else if (found.status !== 'absent' && found.range !== undefined) sources.push({ ...base, range: found.range, sequence: id.sequence });
    }
    return sources;
}

/**
 * The record texts of `sources`, fetching those inside dropped ranges with no lock held.
 * A record that cannot be fetched now (vau.place unreachable) is left out.
 * @param {ValueCacheCapabilities} capabilities
 * @param {Array<DamagedSource>} sources
 * @returns {Promise<Array<{ rawKey: string, replica: 'x' | 'y', identifier: string, text: string }>>}
 */
async function recordTexts(capabilities, sources) {
    /** @type {Array<{ rawKey: string, replica: 'x' | 'y', identifier: string, text: string }>} */
    const texts = [];
    /** @type {Array<{ rawKey: string, replica: 'x' | 'y', identifier: string, range: StoredRange, sequence: bigint }>} */
    const ranged = [];
    for (const source of sources) {
        if ('text' in source) texts.push(source);
        else ranged.push(source);
    }
    if (ranged.length === 0) return texts;
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        const fetcher = makeCacheItemFetcher(capabilities, client, settings, heldStore(store));
        for (const source of ranged) {
            try {
                const text = (await fetchRangeRows(source.range, fetcher)).get(source.sequence);
                if (text !== undefined) texts.push({ ...source, text });
            } catch (error) {
                capabilities.logger.logWarning({ rawKey: source.rawKey, error }, 'The record of a damaged values row could not be fetched; it is left for now');
            }
        }
    } finally {
        await store.close();
    }
    return texts;
}

/**
 * Write every damaged stub row of the live browser database again from its node's
 * current value record. A row written meanwhile by anything else is no longer damaged
 * and is not touched.
 * @param {ValueCacheCapabilities} capabilities
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened at each step.
 * @returns {Promise<MendResult>}
 */
async function mendDamagedRows(capabilities, access = liveDatabaseAccess(capabilities)) {
    if (capabilities.levelDatabase.databaseKind !== 'browser') return { mended: 0, left: 0 };
    const sources = await access(damagedSources);
    if (sources === undefined) return { mended: 0, left: 0 };
    const texts = await recordTexts(capabilities, sources);
    const result = await access(async (db) => {
        const storage = db.browserStorage();
        if (storage === undefined) return { mended: 0, left: 0 };
        await storage.collectUnusedBlobs();
        const still = new Set(storage.damagedStubRows());
        let mended = 0;
        for (const source of texts) {
            const lowered = loweredPayloadText(source.text);
            if (!still.has(source.rawKey) || lowered === undefined) continue;
            /** @type {unknown} */
            const value = JSON.parse(lowered);
            // The write hook turns a large value into its stub and blob, as everywhere.
            await db.schemaStorageForReplica(source.replica).values.put(stringToNodeIdentifier(source.identifier), requireComputedValue(value));
            mended += 1;
        }
        // The scan after the writes lifts what the mended rows held back.
        const collected = await storage.collectUnusedBlobs();
        return { mended, left: collected.damagedRows.length };
    });
    const outcome = result ?? { mended: 0, left: 0 };
    capabilities.logger.logInfo(outcome, 'Mended damaged values rows from their records');
    return outcome;
}

module.exports = {
    mendDamagedRows,
};
