/**
 * The Journal over the Skrynia grant store: the second implementation of the sync
 * transport beside Git (`docs/specs/skrynia-journal-sync.md`).
 *
 * The Journal layer is unchanged: this folder answers the same transport-neutral seams
 * the Git transport answers — the held snapshot reader and summary, the installation
 * recovery source and the canonical bootstrap source — from objects in the grant store.
 */

const { synchronizeSkryniaNoLock } = require('./synchronize');
const { listResetTargets, resetSkryniaNoLock, isResetTargetNotFoundError } = require('./reset');
const { restoreLinkVersion, skryniaInstallationRecoverySource } = require('./recovery');
const { skryniaCanonicalBootstrapSource } = require('./bootstrap');
const { joinWithInvitationLink, isJoinError } = require('./join');
const { cleanUpInvitations, rememberInvitation } = require('./invitations');
const deviceAdmin = require('./device_admin');
const {
    doneName: mediaDoneName,
    downloadDroppedMedia,
    fetchMissingMedia,
    isDroppedMediaMismatchError,
    mediaBytes,
    mediaItemOfFile,
    mediaItemOfPath,
    storedEventMedia,
    uploadPendingMedia,
} = require('./media');
const { hourPeriod, runUnderLease } = require('./jobs');
const { measureLiveVolume, measureVolume } = require('./volume');
const {
    SKRYNIA_TRANSPORT_WORKING_PATH,
    isSkryniaTransportSelected,
    makeClient,
    openJoinedTransport,
    openTransportStore,
    withJoinedTransport,
} = require('./transport');
const errors = require('./errors');
const { takeUpCacheFolder } = require('./cache_token');
const { heldStore, isUnreachableError, makeCacheItemFetcher, withMaintenanceFetching } = require('./cache_items');
const lostItemsModule = require('./lost_items');

/** @typedef {import('./synchronize').SkryniaCapabilities} SkryniaCapabilities */
/** @typedef {import('./media').MediaLibrary} MediaLibrary */
/** @typedef {import('./transport').JoinedTransport} JoinedTransport */

module.exports = {
    ...errors,
    ...lostItemsModule,
    deviceAdmin,
    SKRYNIA_TRANSPORT_WORKING_PATH,
    cleanUpInvitations,
    downloadDroppedMedia,
    fetchMissingMedia,
    heldStore,
    isUnreachableError,
    isDroppedMediaMismatchError,
    isJoinError,
    isResetTargetNotFoundError,
    isSkryniaTransportSelected,
    joinWithInvitationLink,
    listResetTargets,
    makeCacheItemFetcher,
    makeClient,
    mediaBytes,
    mediaDoneName,
    mediaItemOfFile,
    mediaItemOfPath,
    measureLiveVolume,
    measureVolume,
    openJoinedTransport,
    openTransportStore,
    rememberInvitation,
    resetSkryniaNoLock,
    restoreLinkVersion,
    runUnderLease,
    hourPeriod,
    skryniaCanonicalBootstrapSource,
    skryniaInstallationRecoverySource,
    storedEventMedia,
    synchronizeSkryniaNoLock,
    takeUpCacheFolder,
    uploadPendingMedia,
    withJoinedTransport,
    withMaintenanceFetching,
};
