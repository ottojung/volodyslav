/**
 * A browser's storage limit (`docs/specs/skrynia-local-storage-limit.md`): the drop
 * pass that keeps the counted total under it by moving synced items to vau.place, the
 * order it drops them in, when it runs, and the limit setting.
 */

const { TARGET_SHARE, runCacheCleanup, runDropPass } = require('./drop_pass');
const { FETCH_PROTECTION_MILLIS, orderCandidates } = require('./order');
const { DEFAULT_LIMIT_BYTES, isInvalidStorageLimitError, readStorageLimit, writeStorageLimit } = require('./limit_setting');
const { DROP_PASS_INTERVAL_MILLIS, IDLE_WRITE_OUT_MILLIS, makeStorageLimitSchedule } = require('./schedule');

/** @typedef {import('./drop_pass').DropPassResult} DropPassResult */
/** @typedef {import('./drop_pass').StopReason} StopReason */
/** @typedef {import('./order').Candidate} Candidate */
/** @typedef {import('./schedule').StorageLimitSchedule} StorageLimitSchedule */

module.exports = {
    DEFAULT_LIMIT_BYTES,
    DROP_PASS_INTERVAL_MILLIS,
    FETCH_PROTECTION_MILLIS,
    IDLE_WRITE_OUT_MILLIS,
    TARGET_SHARE,
    isInvalidStorageLimitError,
    makeStorageLimitSchedule,
    orderCandidates,
    readStorageLimit,
    runCacheCleanup,
    runDropPass,
    writeStorageLimit,
};
