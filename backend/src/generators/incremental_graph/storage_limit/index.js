/**
 * A browser's storage limit (`docs/specs/skrynia-local-storage-limit.md`): the drop
 * pass that keeps the counted total under it by moving synced items to vau.place, the
 * order it drops them in, when it runs, and the limit setting.
 */

const { TARGET_SHARE, runCacheCleanup, runDropPass } = require('./drop_pass');
const { FETCH_PROTECTION_MILLIS, orderCandidates } = require('./order');
const {
    DEFAULT_LIMIT_BYTES, isInvalidStorageLimitError, isStorageLimitBelowFloorError, isStorageLimitUncountedError,
    readStorageLimit, writeStorageLimit,
} = require('./limit_setting');
const { FLOOR_MARGIN_BYTES, minimumLimitFor, overReasons, storageReport } = require('./report');
const { AGAIN_SOON_MILLIS, DROP_PASS_INTERVAL_MILLIS, IDLE_WRITE_OUT_MILLIS, makeStorageLimitSchedule } = require('./schedule');
const { isInvalidMemoryCapError, readMemoryCap, writeMemoryCap } = require('./memory_setting');

/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */
/** @typedef {import('./drop_pass').StopReason} StopReason */
/** @typedef {import('./order').Candidate} Candidate */
/** @typedef {import('./schedule').StorageLimitSchedule} StorageLimitSchedule */
/** @typedef {import('./report').StorageReport} StorageReport */
/** @typedef {import('./report').OverReason} OverReason */

module.exports = {
    AGAIN_SOON_MILLIS,
    DEFAULT_LIMIT_BYTES,
    DROP_PASS_INTERVAL_MILLIS,
    FETCH_PROTECTION_MILLIS,
    FLOOR_MARGIN_BYTES,
    IDLE_WRITE_OUT_MILLIS,
    TARGET_SHARE,
    isInvalidMemoryCapError,
    isInvalidStorageLimitError,
    isStorageLimitBelowFloorError,
    isStorageLimitUncountedError,
    makeStorageLimitSchedule,
    minimumLimitFor,
    overReasons,
    orderCandidates,
    readMemoryCap,
    readStorageLimit,
    runCacheCleanup,
    runDropPass,
    storageReport,
    writeMemoryCap,
    writeStorageLimit,
};
