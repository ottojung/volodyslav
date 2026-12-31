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
 * published segments. The write happens only when the node's current value record is
 * still the one read before the fetch, since the lock is let go in between.
 *
 * A row that no record rebuilds is left, and counted in `left`: one of the
 * synchronization staging namespace, of a node with no current value, or of a node with
 * a merge rule. A merge node's value is what its rule makes of every merge record after
 * its selected `ValueEvent`, not the payload of that one record, so writing the record's
 * payload would put an old value back (an entry list without the entries saved since).
 * Only a replay of the node's whole history rebuilds it, so such rows are counted in
 * `needsReset` too, and Settings says how to load everything again into this browser.
 */

const { deserializeNodeKey, requireComputedValue, stringToNodeIdentifier, valuesRowOfKey } = require('../database');
const { fetchRangeRows, rangesOfJournal, recordRowAt } = require('../journal_store');
const { heldStore, makeCacheItemFetcher, openJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess } = require('../browser_storage');
const { currentValueRecordId, loweredPayloadText } = require('./synced');

/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_store').StoredRange} StoredRange */
/** @typedef {import('../journal').MergeOf} MergeOf */

/**
 * Which row is damaged, and which record its node's current value is.
 * @typedef {{ rawKey: string, replica: 'x' | 'y', identifier: string, nodeKey: string, author: string, sequence: bigint }} DamagedRow
 */

/**
 * Where the current value record of one damaged row is.
 * @typedef {DamagedRow & ({ text: string } | { range: StoredRange })} DamagedSource
 */

/**
 * @typedef {object} MendResult
 * @property {number} mended - Rows written again from their records.
 * @property {number} left - Damaged rows still found after the mend.
 * @property {number} needsReset - Those of `left` whose node has a merge rule: no one
 *   record rebuilds them, only loading everything again into this browser does.
 */

/**
 * The node a damaged row of a replica belongs to, and whether it has a merge rule, or
 * `undefined` for a row of the synchronization staging namespace or of an identifier
 * the replica does not map.
 * @param {RootDatabase} db
 * @param {string} rawKey
 * @param {MergeOf} mergeOf
 * @returns {Promise<{ replica: 'x' | 'y', identifier: string, nodeKey: string, merged: boolean } | undefined>}
 */
async function nodeOfRow(db, rawKey, mergeOf) {
    const row = valuesRowOfKey(rawKey);
    if (row === undefined || row.namespace === 'sync_staging') return undefined;
    const nodeKey = (await db.loadIdentifierLookupForReplica(row.namespace)).idToKey.get(row.identifier);
    if (nodeKey === undefined) return undefined;
    const merged = mergeOf(deserializeNodeKey(nodeKey)) !== undefined;
    return { replica: row.namespace, identifier: row.identifier, nodeKey: String(nodeKey), merged };
}

/**
 * How many of the damaged rows `rawKeys` belong to a node with a merge rule.
 * @param {RootDatabase} db
 * @param {ReadonlyArray<string>} rawKeys
 * @param {MergeOf} mergeOf
 * @returns {Promise<number>}
 */
async function mergeNodeRows(db, rawKeys, mergeOf) {
    let count = 0;
    for (const rawKey of rawKeys) {
        if ((await nodeOfRow(db, rawKey, mergeOf))?.merged === true) count += 1;
    }
    return count;
}

/**
 * Where the records of the damaged rows are, read after a fresh scan, leaving out the
 * rows of nodes with a merge rule. The caller holds the exclusive lock.
 * @param {RootDatabase} db
 * @param {MergeOf} mergeOf
 * @returns {Promise<Array<DamagedSource>>}
 */
async function damagedSources(db, mergeOf) {
    const storage = db.browserStorage();
    if (storage === undefined) return [];
    await storage.collectUnusedBlobs();
    /** @type {Array<DamagedSource>} */
    const sources = [];
    for (const rawKey of storage.damagedStubRows()) {
        const node = await nodeOfRow(db, rawKey, mergeOf);
        if (node === undefined || node.merged) continue;
        const journal = db.schemaStorageForReplica(node.replica).journal;
        const id = await currentValueRecordId(journal, node.nodeKey);
        if (id === undefined) continue;
        const found = await recordRowAt(rangesOfJournal(journal), id.author, id.sequence);
        const base = {
            rawKey, replica: node.replica, identifier: node.identifier, nodeKey: node.nodeKey,
            author: id.author, sequence: id.sequence,
        };
        if (found.status === 'record') sources.push({ ...base, text: found.text });
        else if (found.status !== 'absent' && found.range !== undefined) sources.push({ ...base, range: found.range });
    }
    return sources;
}

/**
 * Whether the node of `row` still has as its current value the record read before.
 * @param {RootDatabase} db
 * @param {DamagedRow} row
 * @returns {Promise<boolean>}
 */
async function recordStillCurrent(db, row) {
    const id = await currentValueRecordId(db.schemaStorageForReplica(row.replica).journal, row.nodeKey);
    return id !== undefined && id.author === row.author && id.sequence === row.sequence;
}

/**
 * The record texts of `sources`, fetching those inside dropped ranges with no lock held.
 * A record that cannot be fetched now (vau.place unreachable) is left out.
 * @param {ValueCacheCapabilities} capabilities
 * @param {Array<DamagedSource>} sources
 * @returns {Promise<Array<DamagedRow & { text: string }>>}
 */
async function recordTexts(capabilities, sources) {
    /** @type {Array<DamagedRow & { text: string }>} */
    const texts = [];
    /** @type {Array<DamagedRow & { range: StoredRange }>} */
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
 * and is not touched, nor is one whose node got another current value record meanwhile
 * (the next mend reads that one). A row of a node with a merge rule is left.
 * @param {ValueCacheCapabilities} capabilities
 * @param {MergeOf} mergeOf - The running release's merge rule per node.
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened at each step.
 * @returns {Promise<MendResult>}
 */
async function mendDamagedRows(capabilities, mergeOf, access = liveDatabaseAccess(capabilities)) {
    /** @type {MendResult} */
    const none = { mended: 0, left: 0, needsReset: 0 };
    if (capabilities.levelDatabase.databaseKind !== 'browser') return none;
    const sources = await access((db) => damagedSources(db, mergeOf));
    if (sources === undefined) return none;
    const texts = await recordTexts(capabilities, sources);
    const result = await access(async (db) => {
        const storage = db.browserStorage();
        if (storage === undefined) return none;
        await storage.collectUnusedBlobs();
        const still = new Set(storage.damagedStubRows());
        let mended = 0;
        for (const source of texts) {
            const lowered = loweredPayloadText(source.text);
            if (!still.has(source.rawKey) || lowered === undefined || !await recordStillCurrent(db, source)) continue;
            /** @type {unknown} */
            const value = JSON.parse(lowered);
            // The write hook turns a large value into its stub and blob, as everywhere.
            await db.schemaStorageForReplica(source.replica).values.put(stringToNodeIdentifier(source.identifier), requireComputedValue(value));
            mended += 1;
        }
        // The scan after the writes lifts what the mended rows held back.
        const collected = await storage.collectUnusedBlobs();
        return { mended, left: collected.damagedRows.length, needsReset: await mergeNodeRows(db, collected.damagedRows, mergeOf) };
    });
    const outcome = result ?? none;
    capabilities.logger.logInfo(outcome, 'Mended damaged values rows from their records');
    return outcome;
}

module.exports = {
    mendDamagedRows,
};
