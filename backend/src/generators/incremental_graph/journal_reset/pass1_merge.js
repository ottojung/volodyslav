/**
 * Pass 1 of reset for a node with a merge rule (`../journal/merge_fold.js`).
 *
 * A merge node's value is what its rule makes of its merge records over its
 * selected `ValueEvent`'s payload, so reset does not give it the target's value
 * with a `ValueEvent`. A `ValueEvent` whose payload is the rule's value of no
 * change settles only the node's occurrence identity (its `NodeIdentifier` and
 * `createdAt`); one `MergeEvent` with reason `reset` then changes the receiver's
 * current value into the target's, with the change the rule's `toward` gives, and
 * carries the target's `modifiedAt`. Its authority is greater than every record
 * the receiver observed, so it is the newest change the rule admits, which is
 * what makes `toward` reach the target.
 *
 * When the receiver already holds the target's value but not its `modifiedAt`,
 * the merge record's change is `null`: it changes no value and carries the time.
 */

const { changeToward, currentMergeState, foldedModifiedAt, isValueEvent } = require("../journal");

/** @typedef {import('../journal').MergeFold} MergeFold */
/** @typedef {import('../journal').NodeMerge} NodeMerge */
/** @typedef {import('./pass1').ResetDomainEntry} ResetDomainEntry */

/**
 * @typedef {object} ResetMergeRequest
 * @property {'merge'} kind
 * @property {import('../database/node_key').NodeKey} node
 * @property {unknown} change - The rule's change, or `null` for one which carries
 *   only `modifiedAt`.
 * @property {string} modifiedAt
 */

/**
 * The receiver's selected `ValueEvent` of a merge node, if its selection has one.
 * @param {ResetDomainEntry} entry
 * @returns {import('../journal/records').ValueEvent | undefined}
 */
function selectedValueEventOf(entry) {
    const winner = entry.selection === undefined ? undefined : entry.selection.winner;
    return winner !== undefined && isValueEvent(winner) ? winner : undefined;
}

/**
 * Is the selected occurrence of a merge node the target's occurrence, as far as a
 * `ValueEvent` decides it?
 * @param {ResetDomainEntry} entry
 * @param {NodeMerge | undefined} merge - The node's merge rule, if it has one.
 * @returns {boolean | undefined} undefined for a node without a merge rule
 */
function mergeOccurrenceMatches(entry, merge) {
    if (entry.target === undefined || merge === undefined) {
        return undefined;
    }
    const winner = selectedValueEventOf(entry);
    if (winner === undefined) {
        return false;
    }
    return String(winner.nodeIdentifier) === String(entry.target.nodeIdentifier) &&
        winner.createdAt === entry.target.createdAt;
}

/**
 * The `MergeEvent` reset must author for one merge node, if any.
 *
 * The receiver's current value is the rule's state of its merge records with the
 * selected `ValueEvent`'s payload restated under it, or of its merge records
 * alone when this pass authors a new `ValueEvent`, whose payload holds nothing.
 * Throws a `JournalProjectionError` when the rule refuses a retained change or
 * the source's value.
 * @param {ResetDomainEntry} entry
 * @param {MergeFold | undefined} fold - The receiver's fold with the import staged.
 * @param {NodeMerge | undefined} merge - The node's merge rule, if it has one.
 * @param {boolean} valueAuthored - Whether this pass authors a `ValueEvent` for the node.
 * @returns {ResetMergeRequest | undefined}
 */
function mergeRequestOf(entry, fold, merge, valueAuthored) {
    const target = entry.target;
    if (target === undefined || merge === undefined) {
        return undefined;
    }
    const head = valueAuthored ? undefined : selectedValueEventOf(entry);
    const state = currentMergeState(fold, merge, head, entry.nodeKeyString);
    const change = changeToward(merge, state, target.payload, entry.nodeKeyString);
    if (change === undefined) {
        const current = head === undefined ? target.modifiedAt : foldedModifiedAt(fold, head);
        if (current === target.modifiedAt) {
            return undefined;
        }
    }
    return {
        kind: "merge",
        node: entry.selection === undefined ? target.nodeKey : entry.selection.nodeKey,
        change: change === undefined ? null : change,
        modifiedAt: target.modifiedAt,
    };
}

module.exports = {
    mergeOccurrenceMatches,
    mergeRequestOf,
};
