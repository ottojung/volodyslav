const { makeUnchanged } = require("../../incremental_graph");

/**
 * @typedef {import('../../interface/default_graph').Capabilities} Capabilities
 */

/**
 * The ids of the entries the user has deleted, as the next `deleted_entries`
 * computation will write them. `null` until a deletion or restoration sets it.
 *
 * @typedef {object} DeletedEntriesBox
 * @property {Array<string> | null} value
 */

/**
 * @returns {DeletedEntriesBox}
 */
function makeBox() {
    return { value: null };
}

/**
 * The canonical form of a set of deleted entry ids: each id once, in sorted
 * order, so the same set is always stored as the same value.
 *
 * @param {Iterable<string>} ids
 * @returns {Array<string>}
 */
function canonicalIds(ids) {
    return [...new Set(ids)].sort();
}

/**
 * @param {Array<string>} left
 * @param {Array<string>} right
 * @returns {boolean}
 */
function sameIds(left, right) {
    return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * @param {DeletedEntriesBox} box
 * @param {Capabilities} _capabilities
 * @returns {import('../../incremental_graph/types').NodeDefComputor}
 */
function makeComputor(box, _capabilities) {
    return async (_inputs, oldValue, _bindings) => {
        if (box.value === null) {
            // Nothing has been deleted or restored in this process. Keep a persisted
            // value; with none, nothing has ever been deleted.
            if (oldValue === undefined) {
                return { type: "deleted_entries", ids: [] };
            }
            return makeUnchanged();
        }

        const ids = canonicalIds(box.value);
        if (
            oldValue !== undefined &&
            oldValue.type === "deleted_entries" &&
            sameIds(oldValue.ids, ids)
        ) {
            return makeUnchanged();
        }
        return { type: "deleted_entries", ids };
    };
}

module.exports = {
    makeBox,
    makeComputor,
    canonicalIds,
};
