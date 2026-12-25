const { basicContextOf, computeBasicContextForEventId } = require("./compute");
const { deletedIdsOf } = require("../deleted_entries");

/** @typedef {import('../../../event').SerializedEvent} SerializedEvent */
/** @typedef {import('../../incremental_graph/types').ComputedValue} ComputedValue */

/**
 * The entries a context is made of: all but the deleted ones. The entry itself is kept
 * even when deleted, so a deleted entry still has a context.
 * @param {Array<ComputedValue>} inputs - `all_events` and `deleted_entries`.
 * @param {string} eventId
 * @returns {Array<SerializedEvent>}
 */
function candidatesOf(inputs, eventId) {
    const firstInput = inputs[0];
    if (!firstInput || firstInput.type !== "all_events") {
        throw new Error("Expected input of type all_events for basic_context(e) computor");
    }
    const deletedIds = deletedIdsOf(inputs[1], "basic_context(e)");
    return firstInput.events.filter(
        (candidate) => candidate.id === eventId || !deletedIds.has(candidate.id)
    );
}

/**
 * The value `basic_context(e)` would have, without the graph.
 * @param {Array<ComputedValue>} inputs - `all_events` and `deleted_entries`.
 * @param {string} eventId
 * @returns {import('../../incremental_graph/database/types').BasicContextEntry}
 */
function contextOf(inputs, eventId) {
    return basicContextOf(eventId, candidatesOf(inputs, eventId));
}

/**
 * Computes `basic_context(e)` from `all_events` and `deleted_entries`.
 * @type {import('../../incremental_graph/types').NodeDefComputor}
 */
const computor = async (inputs, oldValue, bindings) => {
    const firstBinding = bindings[0];
    if (firstBinding === undefined || typeof firstBinding !== "string") {
        throw new Error(
            "Expected first binding to be a string for basic_context(e) computor, got " +
                JSON.stringify(firstBinding)
        );
    }
    if (oldValue !== undefined && oldValue.type !== "basic_context") {
        throw new Error(
            "Expected oldValue to be of type basic_context or undefined for basic_context(e) computor, got " +
                JSON.stringify(oldValue)
        );
    }
    return computeBasicContextForEventId(firstBinding, oldValue, candidatesOf(inputs, firstBinding));
};

module.exports = {
    computor,
    contextOf,
};
