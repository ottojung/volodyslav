/**
 * Bringing back a value whose cache object is missing or damaged
 * (`docs/specs/skrynia-local-storage-limit.md`, "When things go wrong").
 *
 * Everything in the cache folder was synced, and a value is dropped only when its
 * current value record's payload hashes to the blob (`synced.js`). So the value is
 * rebuilt from that record, read from the replica that names it, lowered into a row as
 * the device writes its own value, and trusted only when it hashes to the stub's hash.
 * When no replica holds such a record, the item counts as lost: `CacheItemLostError`
 * says so in the words Settings shows, and the transport store remembers the item so
 * the interface can show the state later.
 */

const { currentValueRecord, loweredPayloadText, sha256OfText } = require('./synced');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */

/** The message the interface shows for an item that cannot come back. */
const LOST_ITEM_MESSAGE = 'Some older data kept on vau.place for this browser can\'t be read back. ' +
    'Your entries are safe on vau.place. Reset this browser to load them again.';

/** Where the transport store remembers items that could not come back. */
const LOST_ITEM_PREFIX = 'cache-lost/';

/**
 * A dropped value whose cache object is missing or damaged, and that no local record
 * rebuilds.
 */
class CacheItemLostError extends Error {
    /** @param {string} sha256 */
    constructor(sha256) {
        super(LOST_ITEM_MESSAGE);
        this.name = 'CacheItemLostError';
        this.sha256 = sha256;
    }
}

/**
 * @param {unknown} object
 * @returns {object is CacheItemLostError}
 */
function isCacheItemLostError(object) {
    return object instanceof CacheItemLostError;
}

/**
 * The stored text of the blob of hash `sha256`, rebuilt from the current value record
 * of a row that names it, or `undefined` when no replica's record rebuilds it.
 * @param {RootDatabase} db
 * @param {Array<BlobNamingRow>} rows - The rows naming the blob.
 * @returns {Promise<string | undefined>}
 */
async function rebuildBlobFromRecords(db, rows) {
    for (const row of rows) {
        if (row.namespace === 'sync_staging') continue;
        const nodeKey = (await db.loadIdentifierLookupForReplica(row.namespace)).idToKey.get(row.identifier);
        if (nodeKey === undefined) continue;
        const record = await currentValueRecord(db, row.namespace, String(nodeKey));
        if (record === undefined) continue;
        const lowered = loweredPayloadText(record.text);
        if (lowered !== undefined && sha256OfText(lowered) === row.stub.sha256) return lowered;
    }
    return undefined;
}

/**
 * Remember that the item of hash `sha256` could not come back.
 * @param {LocalStore} store
 * @param {string} sha256
 * @param {number} bytes
 * @returns {Promise<void>}
 */
async function rememberLostItem(store, sha256, bytes) {
    await store.writeValue(LOST_ITEM_PREFIX + sha256, { sha256, bytes });
}

/**
 * Forget an item that came back after all.
 * @param {LocalStore} store
 * @param {string} sha256
 * @returns {Promise<void>}
 */
async function forgetLostItem(store, sha256) {
    if (await store.readValue(LOST_ITEM_PREFIX + sha256) !== undefined) {
        await store.deleteValue(LOST_ITEM_PREFIX + sha256);
    }
}

/**
 * The items that could not come back, for the interface.
 * @param {LocalStore} store
 * @returns {Promise<Array<string>>} - Their hashes.
 */
async function lostItems(store) {
    return (await store.listValues(LOST_ITEM_PREFIX)).map(([name]) => name.slice(LOST_ITEM_PREFIX.length));
}

module.exports = {
    CacheItemLostError,
    LOST_ITEM_MESSAGE,
    forgetLostItem,
    isCacheItemLostError,
    lostItems,
    rebuildBlobFromRecords,
    rememberLostItem,
};
