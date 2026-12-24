const { makeUnchanged } = require("../../incremental_graph");

/**
 * The `deleted_entries` computor.
 *
 * `deleted_entries` has a merge rule (`./merge.js`): deleting an entry merges its id in and
 * restoring it merges the id out (`IncrementalGraph.merge`), so the computor never
 * writes ids. It only gives a node with no value yet its initial value, with
 * nothing deleted, and keeps a value it already has.
 *
 * @type {import('../../incremental_graph/types').NodeDefComputor}
 */
const computor = async (_inputs, oldValue, _bindings) => {
    if (oldValue === undefined) {
        return { type: "deleted_entries", ids: [] };
    }
    return makeUnchanged();
};

module.exports = {
    computor,
};
