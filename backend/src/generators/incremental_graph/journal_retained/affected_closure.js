/**
 * The affected closure of one retained projection cut: the nodes whose resolved
 * certificate can have changed since the last cut (`./retained.js`).
 */

const { journalRecordIdToString } = require("../journal");

/** @typedef {import('../journal/types').JournalRecordId} JournalRecordId */
/** @typedef {import('./retained').RetainedReplayState} RetainedReplayState */

/**
 * The nodes whose resolved certificate can have changed since the last cut.
 *
 * A node is affected when it is named by an admitted record, when its own selected
 * occurrence changed, or when one of its current direct inputs did or received a
 * merge record, because a
 * certificate is decided by its own occurrence, its own invalidations and the
 * current occurrences of its inputs. The closure is taken over the current schema
 * DAG, so a change to a leaf reaches every node whose freshness or proof it feeds.
 *
 * @param {RetainedReplayState} state
 * @param {Map<string, JournalRecordId>} selected
 * @param {ReadonlyArray<string>} nodeKeyStrings
 * @returns {Set<string>}
 */
function affectedClosure(state, selected, nodeKeyStrings) {
    /** @type {Map<string, string[]>} */
    const dependents = new Map();
    for (const nodeKeyString of nodeKeyStrings) {
        const inputs = state.currentInputKeysOfNode(nodeKeyString);
        for (const inputKeyString of inputs) {
            const existing = dependents.get(inputKeyString);
            if (existing === undefined) {
                dependents.set(inputKeyString, [nodeKeyString]);
            } else {
                existing.push(nodeKeyString);
            }
        }
    }
    /** @type {Set<string>} */
    const affected = new Set(state.touched);
    /** @type {string[]} */
    const frontier = [];
    // A merge node's value changes without its `ValueId` changing, and its
    // dependents' certificates are decided by whether they observed every merge, so
    // a merge node named by an admitted record seeds the closure as a changed
    // occurrence does.
    for (const nodeKeyString of state.touched) {
        if (state.proofs.folds.has(nodeKeyString)) {
            frontier.push(nodeKeyString);
        }
    }
    for (const nodeKeyString of nodeKeyStrings) {
        const was = state.selected.get(nodeKeyString);
        const now = selected.get(nodeKeyString);
        if (was === undefined && now === undefined) {
            continue;
        }
        if (
            was === undefined ||
            now === undefined ||
            journalRecordIdToString(was) !== journalRecordIdToString(now)
        ) {
            affected.add(nodeKeyString);
            frontier.push(nodeKeyString);
        }
    }
    while (frontier.length > 0) {
        const current = frontier.pop();
        if (current === undefined) {
            break;
        }
        for (const dependent of dependents.get(current) ?? []) {
            if (affected.has(dependent)) {
                continue;
            }
            affected.add(dependent);
            frontier.push(dependent);
        }
    }
    return affected;
}

module.exports = {
    affectedClosure,
};
