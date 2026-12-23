const { deletedIdsOf, visibleEvents } = require("../deleted_entries");

/**
 * The entries that have not been deleted, most recent first.
 *
 * Inputs: `all_events`, `deleted_entries`.
 *
 * @type {import('../../incremental_graph/types').NodeDefComputor}
 */
const computor = async (inputs, _oldValue, _bindings) => {
    const allEventsEntry = inputs[0];
    if (!allEventsEntry || allEventsEntry.type !== "all_events") {
        return { type: "sorted_events_descending", events: [] };
    }
    const deletedIds = deletedIdsOf(inputs[1], "sorted_events_descending");

    const events = visibleEvents(allEventsEntry.events, deletedIds);
    events.sort((a, b) => b.date.localeCompare(a.date));
    return { type: "sorted_events_descending", events };
};

module.exports = {
    computor,
};
