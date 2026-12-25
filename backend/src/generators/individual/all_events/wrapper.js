const { makeUnchanged } = require("../../incremental_graph");

/**
 * The `all_events` computor.
 *
 * `all_events` has a merge rule (`./merge.js`): its value is the fold of the changes the
 * entry transaction merges into it (`IncrementalGraph.merge`), so the computor
 * never writes entries. It only gives a node with no value yet its initial empty
 * value, and keeps a value it already has.
 *
 * @type {import('../../incremental_graph/types').NodeDefComputor}
 */
const computor = async (_inputs, oldValue, _bindings) => {
    if (oldValue === undefined) {
        return { type: "all_events", events: [] };
    }
    return makeUnchanged();
};

module.exports = {
    computor,
};
