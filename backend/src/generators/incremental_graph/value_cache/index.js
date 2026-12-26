/**
 * A browser database's large values and its cache folder on vau.place
 * (`docs/specs/skrynia-local-storage-limit.md`): dropping a value whose record is
 * published, fetching it back by its hash, rebuilding it from its record when its cache
 * object is lost, and deleting cache objects no stub names. Nothing here runs by itself:
 * the drop pass that decides what to drop and when is its caller.
 */

const { dropBlob, fetchBlob } = require('./drop_fetch');
const { cleanUpCacheFolder } = require('./cleanup');
const { isCacheItemPinned, pinCacheItem, pinnedCacheItems } = require('./pins');
const { LOST_ITEM_MESSAGE, isCacheItemLostError, lostItems } = require('./recovery');

/** @typedef {import('./drop_fetch').DropOutcome} DropOutcome */
/** @typedef {import('./drop_fetch').FetchOutcome} FetchOutcome */
/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('./cleanup').CacheCleanup} CacheCleanup */

module.exports = {
    LOST_ITEM_MESSAGE,
    cleanUpCacheFolder,
    dropBlob,
    fetchBlob,
    isCacheItemLostError,
    isCacheItemPinned,
    lostItems,
    pinCacheItem,
    pinnedCacheItems,
};
