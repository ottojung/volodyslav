/**
 * Volodyslav's transport over the shared Skrynia grant service.
 *
 * This folder knows grants, keys and object formats, and nothing of the Journal: the
 * engine side (`generators/incremental_graph/skrynia_sync`) decides what to publish and
 * how to import, and calls in here to move bytes.
 */

const bytes = require("./bytes");
const cacheFolder = require("./cache_folder");
const cacheFolderAdmin = require("./cache_folder_admin");
const cacheGrant = require("./cache_grant");
const deviceAdminObject = require("./device_admin_object");
const { listAll, makeGrantClient } = require("./client");
const devices = require("./devices");
const errors = require("./errors");
const { createImmutable, isImmutableObjectConflictError, readImmutable } = require("./immutable");
const invitation = require("./invitation");
const layout = require("./layout");
const lease = require("./lease");
const { makeLocalStore } = require("./local_store");
const media = require("./media");
const { makeMemoryGrantStore } = require("./memory_store");
const plan = require("./plan");
const segments = require("./segments");
const settings = require("./settings");
const stateCodec = require("./state_codec");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./client').GrantTransport} GrantTransport */
/** @typedef {import('./local_store').LocalStore} LocalStore */
/** @typedef {import('./local_store').LocalLevel} LocalLevel */
/** @typedef {import('./local_store').PublishedRecord} PublishedRecord */
/** @typedef {import('./local_store').OutboxRecord} OutboxRecord */
/** @typedef {import('./memory_store').MemoryGrantStore} MemoryGrantStore */
/** @typedef {import('./plan').AuthorLayout} AuthorLayout */
/** @typedef {import('./plan').RecordTexts} RecordTexts */
/** @typedef {import('./plan').UnchangedRun} UnchangedRun */
/** @typedef {import('./settings').TransportSettings} TransportSettings */
/** @typedef {import('./settings').DeviceTokens} DeviceTokens */
/** @typedef {import('./state_codec').DeviceState} DeviceState */
/** @typedef {import('./state_codec').AuthorCoverage} AuthorCoverage */
/** @typedef {import('./state_codec').SegmentRef} SegmentRef */
/** @typedef {import('./media').MediaItem} MediaItem */
/** @typedef {import('./invitation').Invitation} Invitation */
/** @typedef {import('./devices').DeviceIssuers} DeviceIssuers */
/** @typedef {import('./device_admin_object').DeviceAdmin} DeviceAdmin */
/** @typedef {import('./device_admin_object').CacheEntry} CacheEntry */
/** @typedef {import('./cache_grant').CacheRoomError} CacheRoomError */
/** @typedef {import('./cache_grant').OwnerAccess} OwnerAccess */
/** @typedef {import('./cache_folder_admin').PendingCacheGrants} PendingCacheGrants */
/** @typedef {import('./settings').CacheToken} CacheToken */
/** @typedef {import('./cache_folder').CacheFolder} CacheFolder */
/** @typedef {import('./segments').SegmentLine} SegmentLine */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {import('./lease').Lease} Lease */

module.exports = {
    ...bytes,
    ...cacheFolder,
    ...cacheFolderAdmin,
    ...cacheGrant,
    ...deviceAdminObject,
    ...devices,
    ...errors,
    ...invitation,
    ...layout,
    ...lease,
    ...media,
    ...plan,
    ...segments,
    ...settings,
    ...stateCodec,
    createImmutable,
    isImmutableObjectConflictError,
    listAll,
    makeGrantClient,
    makeLocalStore,
    makeMemoryGrantStore,
    readImmutable,
};
