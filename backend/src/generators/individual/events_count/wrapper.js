const { deletedIdsOf, visibleEvents } = require("../deleted_entries");

/**
 * The number of entries that have not been deleted.
 *
 * Inputs: `all_events`, `deleted_entries`.
 *
 * @type {import('../../incremental_graph/types').NodeDefComputor}
 */
const computor = async (inputs, _oldValue, _bindings) => {
    const allEventsEntry = inputs[0];
    if (!allEventsEntry || allEventsEntry.type !== "all_events") {
        return { type: "events_count", count: 0 };
    }
    const deletedIds = deletedIdsOf(inputs[1], "events_count");
    return { type: "events_count", count: visibleEvents(allEventsEntry.events, deletedIds).length };
};

module.exports = {
    computor,
};
