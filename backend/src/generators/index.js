/**
 * Generators module.
 * Provides the incremental graph interface for event-driven computation.
 */

const { makeInterface, isInterface } = require('./interface');
const { event: individualEvent } = require('./individual');
const {
    isMissingTimestamp,
    rebuildProjection,
    skryniaSync,
} = require('./incremental_graph');

/** @typedef {import('./interface').Interface} Interface */

module.exports = {
    makeInterface,
    isInterface,
    isEventNotFoundError: individualEvent.isEventNotFoundError,
    isMissingTimestamp,
    rebuildProjection,
    skryniaSync,
};
