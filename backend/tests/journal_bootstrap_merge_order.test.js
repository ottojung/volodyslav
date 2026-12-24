/**
 * Canonical bootstrap of a pre-Journal replica whose merge node stores its elements
 * in another order than its merge operator's.
 *
 * Replay gives `all_events` its entries by date then id, while a pre-Journal replica
 * stores them in the order they were added, and a reader such as a stable sort may
 * depend on that order. The pre-Journal read therefore reads every direct reader of
 * a reordered merge node as legacy-stale, so bootstrap invalidates it and its next
 * pull recomputes it.
 */

const { withReorderedReadersStale } = require("../src/generators/incremental_graph/journal_bootstrap_source");

const ALL_EVENTS = JSON.stringify({ head: "all_events", args: [] });
const DELETED = JSON.stringify({ head: "deleted_entries", args: [] });
const SORTED = JSON.stringify({ head: "sorted_events_descending", args: [] });
const CONFIG = JSON.stringify({ head: "config", args: [] });

/**
 * @param {string} id
 * @param {string} date
 */
function entry(id, date) {
    return { id, date, original: id, input: id, creator: { name: "t", uuid: "u", version: "0", hostname: "h" } };
}

/**
 * @param {Array<object>} events
 * @param {Array<string>} ids
 */
function nodes(events, ids) {
    return [
        { nodeKeyString: ALL_EVENTS, payload: { type: "all_events", events }, upToDate: true, validInputs: [] },
        { nodeKeyString: DELETED, payload: { type: "deleted_entries", ids }, upToDate: true, validInputs: [] },
        { nodeKeyString: SORTED, payload: { type: "sorted_events_descending", events: [] }, upToDate: true, validInputs: [ALL_EVENTS, DELETED] },
        { nodeKeyString: CONFIG, payload: { type: "config", config: {} }, upToDate: true, validInputs: [] },
    ];
}

describe("pre-Journal readers of a reordered merge node", () => {
    test("stay up to date when every merge node is already in its operator's order", () => {
        const observed = nodes([entry("a", "2024-01-01T00:00:00.000Z"), entry("b", "2024-01-02T00:00:00.000Z")], ["x", "y"]);
        expect(withReorderedReadersStale(observed)).toBe(observed);
    });

    test("are read as stale when all_events is stored out of date order", () => {
        const observed = nodes([entry("b", "2024-01-02T00:00:00.000Z"), entry("a", "2024-01-01T00:00:00.000Z")], []);
        const read = withReorderedReadersStale(observed);
        expect(read.map((node) => node.upToDate)).toEqual([true, true, false, true]);
    });

    test("are read as stale when deleted_entries is stored out of id order", () => {
        const observed = nodes([], ["y", "x"]);
        expect(withReorderedReadersStale(observed).map((node) => node.upToDate)).toEqual([true, true, false, true]);
    });
});
