/**
 * Hiding deleted entries from the nodes built from `all_events`.
 *
 * Deleting an entry keeps it in `all_events` and adds its id to
 * `deleted_entries`. Every node that shows entries takes `deleted_entries` as an
 * input and keeps only the entries whose ids it does not hold.
 */

/** @typedef {import('../../incremental_graph/database/types').ComputedValue} ComputedValue */
/** @typedef {import('../../../event').SerializedEvent} SerializedEvent */

/**
 * The set of deleted entry ids carried by a `deleted_entries` input.
 *
 * A graph whose node does not take `deleted_entries` as an input deletes
 * nothing, so an absent input is the empty set.
 *
 * @param {ComputedValue | undefined} input
 * @param {string} computorName - The dependent node, for the error message.
 * @returns {Set<string>}
 */
function deletedIdsOf(input, computorName) {
    if (input === undefined) {
        return new Set();
    }
    if (input.type !== "deleted_entries") {
        throw new Error(
            `Expected input of type deleted_entries for ${computorName} computor, got ` +
                JSON.stringify(input?.type)
        );
    }
    return new Set(input.ids);
}

/**
 * The entries of `events` that have not been deleted.
 *
 * @param {Array<SerializedEvent>} events
 * @param {Set<string>} deletedIds
 * @returns {Array<SerializedEvent>}
 */
function visibleEvents(events, deletedIds) {
    if (deletedIds.size === 0) {
        return events;
    }
    return events.filter((event) => !deletedIds.has(event.id));
}

module.exports = {
    deletedIdsOf,
    visibleEvents,
};
