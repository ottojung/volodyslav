/**
 * Generators module.
 * Provides the incremental graph interface for event-driven computation.
 */

const { makeInterface, isInterface, defaultGraphMergeOf } = require('./interface');
const { event: individualEvent } = require('./individual');
const {
    isMissingTimestamp,
    isNeedsVauPlaceError,
    rebuildProjection: rebuildProjectionWith,
    skryniaSync,
    browserStorage,
    valueCache,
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

module.exports = {
    makeInterface,
    isInterface,
    isEventNotFoundError: individualEvent.isEventNotFoundError,
    isMissingTimestamp,
    isNeedsVauPlaceError,
    rebuildProjection,
    skryniaSync,
    browserStorage,
    valueCache,
};
