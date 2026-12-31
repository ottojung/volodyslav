/**
 * A browser database's large values and its cache folder on vau.place
 * (`docs/specs/skrynia-local-storage-limit.md`): dropping a value whose record is
 * published, fetching it back by its hash, rebuilding it from its record when its cache
 * object is lost, and deleting cache objects no stub names. A graph fetches the values it
 * meets dropped through `makeMissingDataSource`; nothing else here runs by itself: the
 * drop pass (`storage_limit`) decides what to drop and when.
 */

const { dropBlob, fetchBlob, fetchBlobInto } = require('./drop_fetch');
const { makeMissingDataSource } = require('./missing_data_source');
const { withMaintenanceValueFetching } = require('./pass_fetch');
const { dropMediaContents, fetchMediaContents, mediaItemNameOf, noteMediaUse } = require('./media');
const { cleanUpCacheFolder } = require('./cleanup');
const { isCacheItemPinned, pinCacheItem, pinnedCacheItems } = require('./pins');
const { LOST_ITEM_MESSAGE, isCacheItemLostError, lostItems } = require('./recovery');
const { blobDropRefusal, keptLocalOf } = require('./synced');
const { makeBlobIndex } = require('./blob_index');
const { mendDamagedRows } = require('./mend');

/** @typedef {import('./drop_fetch').DropOutcome} DropOutcome */
/** @typedef {import('./drop_fetch').DropShared} DropShared */
/** @typedef {import('./blob_index').BlobIndex} BlobIndex */
/** @typedef {import('./drop_fetch').FetchOutcome} FetchOutcome */
/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('./cleanup').CacheCleanup} CacheCleanup */
/** @typedef {import('./synced').KeptLocal} KeptLocal */
/** @typedef {import('./mend').MendResult} MendResult */

module.exports = {
    LOST_ITEM_MESSAGE,
    blobDropRefusal,
    cleanUpCacheFolder,
    dropBlob,
    dropMediaContents,
    fetchBlob,
    fetchBlobInto,
    fetchMediaContents,
    isCacheItemLostError,
    isCacheItemPinned,
    keptLocalOf,
    lostItems,
    makeBlobIndex,
    makeMissingDataSource,
    mediaItemNameOf,
    mendDamagedRows,
    noteMediaUse,
    pinCacheItem,
    pinnedCacheItems,
    withMaintenanceValueFetching,
};
