/**
 * Bringing back a value whose cache object is missing or damaged
 * (`docs/specs/skrynia-local-storage-limit.md`, "When things go wrong").
 *
 * Everything in the cache folder was synced, and a value is dropped only when its
 * current value record's payload hashes to the blob (`synced.js`). So the value is
 * rebuilt from that record, read from the replica that names it, lowered into a row as
 * the device writes its own value, and trusted only when it hashes to the stub's hash.
 * The record's own row may be dropped too, inside a range: the range is then read like
 * any dropped range, from the cache folder or, when its object is gone as well, from
 * this device's published segments (`skrynia_sync/cache_items.js`).
 *
 * Where the record is is read under the exclusive lock; the range is fetched with no
 * lock held. When no record rebuilds the value, the item counts as lost:
 * `CacheItemLostError` says so in the words Settings shows, and the transport store
 * remembers the item so the interface can show the state later.
 */

const { fetchRangeRows, rangesOfJournal, recordRowAt } = require('../journal_store');
const {
    CacheItemLostError, LOST_ITEM_MESSAGE, forgetLostItem, isCacheItemLostError, lostItems, rememberLostItem,
} = require('../skrynia_sync');
const { currentValueRecordId, loweredPayloadText, sha256OfText } = require('./synced');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../journal_store').StoredRange} StoredRange */
/** @typedef {import('../journal_store').JournalItemFetcher} JournalItemFetcher */

/**
 * Where the current value record of one row naming a blob is: its stored text, or the
 * dropped range that holds it.
 * @typedef {{ sha256: string, text: string } | { sha256: string, range: StoredRange, sequence: bigint }} RecordSource
 */

/**
 * Where the current value records of the rows naming a blob are. The caller holds the
 * exclusive lock.
 * @param {RootDatabase} db
 * @param {Array<BlobNamingRow>} rows - The rows naming the blob.
 * @returns {Promise<Array<RecordSource>>}
 */
async function recordSourcesOf(db, rows) {
    /** @type {Array<RecordSource>} */
    const sources = [];
    /**
     * Each replica's identifier map, loaded once for all the rows.
     * @type {Map<string, Awaited<ReturnType<RootDatabase['loadIdentifierLookupForReplica']>>['idToKey']>}
     */
    const maps = new Map();
    for (const row of rows) {
        if (row.namespace === 'sync_staging') continue;
        const map = maps.get(row.namespace) ?? (await db.loadIdentifierLookupForReplica(row.namespace)).idToKey;
        maps.set(row.namespace, map);
        const nodeKey = map.get(row.identifier);
        if (nodeKey === undefined) continue;
        const journal = db.schemaStorageForReplica(row.namespace).journal;
        const id = await currentValueRecordId(journal, String(nodeKey));
        if (id === undefined) continue;
        const found = await recordRowAt(rangesOfJournal(journal), id.author, id.sequence);
        if (found.status === 'record') {
            sources.push({ sha256: row.stub.sha256, text: found.text });
        } else if (found.status !== 'absent' && found.range !== undefined) {
            sources.push({ sha256: row.stub.sha256, range: found.range, sequence: id.sequence });
        }
    }
    return sources;
}

/**
 * The stored text of the blob, rebuilt from the first record that lowers to bytes of
 * its hash, or `undefined` when none does. A dropped range is read with `fetcher`,
 * with no lock held.
 * @param {ReadonlyArray<RecordSource>} sources
 * @param {JournalItemFetcher} fetcher
 * @returns {Promise<string | undefined>}
 */
async function rebuildBlobFromSources(sources, fetcher) {
    for (const source of sources) {
        const text = 'text' in source ? source.text : (await fetchRangeRows(source.range, fetcher)).get(source.sequence);
        const lowered = text === undefined ? undefined : loweredPayloadText(text);
        if (lowered !== undefined && sha256OfText(lowered) === source.sha256) return lowered;
    }
    return undefined;
}

module.exports = {
    CacheItemLostError,
    LOST_ITEM_MESSAGE,
    forgetLostItem,
    isCacheItemLostError,
    lostItems,
    rebuildBlobFromSources,
    recordSourcesOf,
    rememberLostItem,
};
