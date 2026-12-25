/**
 * The nodes whose value exists only because the user, or a job, set it: `config`,
 * `ontology` and `diary_most_important_info_summary`.
 *
 * Reading one which nobody has set gives its default without materializing the
 * node. A materialized default would carry the time of the read, so the next
 * synchronization would take it for a newer value than the one another device
 * really set, and replace that one everywhere.
 */

const { config, diarySummary, ontology } = require("../individual");

/** @typedef {import('../incremental_graph').IncrementalGraph} IncrementalGraph */
/** @typedef {import('../incremental_graph/types').ComputedValue} ComputedValue */

/**
 * @param {string} head
 * @returns {ComputedValue | undefined} undefined for a node which is not a user-set one
 */
function defaultEntryOf(head) {
    switch (head) {
        case "config":
            return config.makeDefaultEntry();
        case "ontology":
            return ontology.makeDefaultEntry();
        case "diary_most_important_info_summary":
            return diarySummary.makeDefaultSummary();
        default:
            return undefined;
    }
}

/**
 * The default of a user-set node which nobody has set, or undefined when the node
 * is not a user-set one or already has a value.
 *
 * Takes no lock: the caller must keep the active replica in place, by holding
 * `withGraph` or by running inside a pull.
 * @param {IncrementalGraph} graph
 * @param {string} head
 * @param {Array<import('../incremental_graph/types').ConstValue>} args
 * @returns {Promise<ComputedValue | undefined>}
 */
async function defaultOfNeverSetNode(graph, head, args) {
    const defaultEntry = defaultEntryOf(head);
    if (defaultEntry === undefined || await graph.unsafeGetValue(head, args) !== undefined) {
        return undefined;
    }
    return defaultEntry;
}

module.exports = {
    defaultOfNeverSetNode,
};
