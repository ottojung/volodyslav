/**
 * The merge rule of `deleted_entries`: a keyed set of entry ids, each its own key,
 * in ascending order.
 *
 * Deleting an entry puts its id and restoring it removes the id
 * (`IncrementalGraph.merge`). Per id, the change with the greatest stamp wins
 * (`../keyed_set`), so of a delete and a restore of one entry the newer decides,
 * and changes of different entries are all kept.
 */

const { makeKeyedSetMerge } = require("../keyed_set");

const merge = makeKeyedSetMerge({
    name: "deleted_entries",
    readElement: (element) => (typeof element === "string" ? element : undefined),
    keyOf: (id) => id,
    elementsOf: (value) => ("type" in value && value.type === "deleted_entries" && "ids" in value ? value.ids : undefined),
    compare: (left, right) => (left < right ? -1 : left > right ? 1 : 0),
    valueOfOrdered: (ordered) => ({ type: "deleted_entries", ids: ordered }),
});

module.exports = {
    merge,
};
