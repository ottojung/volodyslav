/**
 * Test helpers for the `all_events` node, which has a merge rule.
 *
 * Its computor only gives the node its initial empty value; entries reach it as
 * merges (`IncrementalGraph.merge`). A test which used to put entries into the
 * computor's box before the first pull merges them in instead.
 */

const { serialize } = require("../src/event");
const allEvents = require("../src/generators/individual/all_events");

/**
 * The `all_events` node definition of the real graph.
 * @returns {object}
 */
function allEventsNodeDef() {
    return {
        output: "all_events",
        inputs: [],
        computor: allEvents.computor,
        merge: allEvents.merge,
        isDeterministic: false,
        hasSideEffects: false,
    };
}

/**
 * Merge entries into the `all_events` node of `graph`, materializing it first
 * when it has no value yet.
 * @param {{merge: (name: string, change: unknown) => Promise<object>}} graph
 * @param {Array<object>} events - Live events (with a `DateTime` date and an `EventId` id).
 * @returns {Promise<object>}
 */
async function mergeEvents(graph, events) {
    return await graph.merge("all_events", { put: events.map((event) => serialize({}, event)), remove: [] });
}

module.exports = {
    allEventsNodeDef,
    mergeEvents,
};
