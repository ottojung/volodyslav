/**
 * Items of this browser's cache folder that could not come back
 * (`docs/specs/skrynia-local-storage-limit.md`, "When things go wrong").
 *
 * A dropped value or Journal range whose cache object is missing or damaged is rebuilt
 * from the published Journal. When that fails too, the item counts as lost: the
 * operation that needed it fails with `CacheItemLostError`, whose message is the one
 * Settings shows, and the transport store remembers the item under `cache-lost/<sha256>`
 * until it comes back, so Settings can show the state later.
 */

/** @typedef {import('../../../skrynia').LocalStore} LocalStore */

/** The message the interface shows for an item that cannot come back. */
const LOST_ITEM_MESSAGE = 'Some older data kept on vau.place for this browser can\'t be read back. ' +
    'Settings, under Storage, says whether anything saved here is not on vau.place yet, and how to load everything again.';

/** Where the transport store remembers items that could not come back. */
const LOST_ITEM_PREFIX = 'cache-lost/';

/**
 * A dropped item whose cache object is missing or damaged, and that neither a local
 * record nor the published Journal rebuilds.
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
    rememberLostItem,
};
