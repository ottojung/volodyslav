/**
 * The entry-list nodes the default graph had until December 2026, for the tests of
 * databases which still hold them. Each stored the whole list, or its first `n`
 * entries, as its value.
 */

/** @returns {Array<import("../src/generators/incremental_graph/types").NodeDef>} */
function retiredListNodeDefs() {
    const node = (/** @type {*} */ output, /** @type {*} */ inputs, /** @type {*} */ computor) =>
        ({ output, inputs, computor, isDeterministic: true, hasSideEffects: false });
    return [
        node("sorted_events_descending", ["all_events", "deleted_entries"], async ([all, deleted]) => ({
            type: "sorted_events_descending",
            events: all.events
                .filter((/** @type {*} */ event) => !deleted.ids.includes(event.id))
                .sort((/** @type {*} */ a, /** @type {*} */ b) => b.date.localeCompare(a.date)),
        })),
        node("sorted_events_ascending", ["sorted_events_descending"], async ([sorted]) =>
            ({ type: "sorted_events_ascending", events: [...sorted.events].reverse() })),
        node("last_entries(n)", ["sorted_events_descending"], async ([sorted], _old, [n]) =>
            ({ type: "last_entries", n, events: sorted.events.slice(0, n) })),
        node("first_entries(n)", ["sorted_events_ascending"], async ([sorted], _old, [n]) =>
            ({ type: "first_entries", n, events: sorted.events.slice(0, n) })),
    ];
}

const RETIRED_LIST_HEADS = ["sorted_events_descending", "sorted_events_ascending", "last_entries", "first_entries"];

module.exports = { RETIRED_LIST_HEADS, retiredListNodeDefs };
