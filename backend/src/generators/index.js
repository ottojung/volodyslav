/**
 * Generators module.
 * Provides the incremental graph interface for event-driven computation.
 */

const { makeInterface, isInterface, defaultGraphMergeOf } = require('./interface');
const { event: individualEvent } = require('./individual');
const {
    isMissingTimestamp,
    isNeedsVauPlaceError,
    isJournalVersionCompatibilityError,
    holdsDroppedValue,
    readStoredVersion,
    rebuildProjection: rebuildProjectionWith,
    skryniaSync,
    browserStorage,
    valueCache,
    storageLimit,
} = require('./incremental_graph');

/** @typedef {import('./interface').Interface} Interface */

/**
 * Rebuild the local database's projection from its own Journal, with the default
 * graph's merge rules.
 * @param {import('./interface/types').GeneratorsCapabilities} capabilities
 * @returns {ReturnType<typeof rebuildProjectionWith>}
 */
function rebuildProjection(capabilities) {
    return rebuildProjectionWith(capabilities, defaultGraphMergeOf(capabilities));
}

/**
 * The storage-limit schedule of a browser engine with the default graph: the values of
 * its merge nodes and the values an entry save reads stay on the device.
 * @param {import('../capabilities/root').Capabilities} capabilities
 * @param {ReadonlyArray<{ head: string, args: Array<never> }>} entrySaveReads - What an entry save reads (`entry.js`).
 * @returns {import('./incremental_graph/storage_limit').StorageLimitSchedule}
 */
function makeDefaultStorageLimitSchedule(capabilities, entrySaveReads) {
    const mergeOf = defaultGraphMergeOf(capabilities);
    return storageLimit.makeStorageLimitSchedule(capabilities, valueCache.keptLocalOf(mergeOf, entrySaveReads), mergeOf);
}

module.exports = {
    makeInterface,
    makeDefaultStorageLimitSchedule,
    isInterface,
    isEventNotFoundError: individualEvent.isEventNotFoundError,
    isMissingTimestamp,
    isNeedsVauPlaceError,
    isJournalVersionCompatibilityError,
    holdsDroppedValue,
    readStoredVersion,
    rebuildProjection,
    skryniaSync,
    browserStorage,
    valueCache,
    storageLimit,
};
