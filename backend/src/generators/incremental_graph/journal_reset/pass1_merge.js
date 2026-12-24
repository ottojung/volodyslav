/**
 * Pass 1 of reset for a node with a merge operator (`../journal/merge_fold.js`).
 *
 * A merge node's value is the fold of its merge records over its selected
 * `ValueEvent`'s payload, so reset does not give it the target's value with a
 * `ValueEvent`. A `ValueEvent` with an empty payload settles only the node's
 * occurrence identity (its `NodeIdentifier` and `createdAt`); one `MergeEvent`
 * with reason `reset` then changes the receiver's current value into the
 * target's: it puts every target element the receiver does not hold as it is,
 * removes every key the target does not hold, and carries the target's
 * `modifiedAt`. Its authority
 * is greater than every record the receiver observed, so its change wins every
 * key it names.
 *
 * When the receiver already holds the target's value but not its `modifiedAt`,
 * the merge restates one key as it already stands, which changes no value and
 * carries the time.
 */

const {
    currentMergeEntries,
    foldedModifiedAt,
    isValueEvent,
    mergeChangeToward,
    mergeOperatorOf,
} = require("../journal");

/** @typedef {import('../journal/merge_fold').MergeFold} MergeFold */
/** @typedef {import('./pass1').ResetDomainEntry} ResetDomainEntry */

/**
 * @typedef {object} ResetMergeRequest
 * @property {'merge'} kind
 * @property {import('../database/node_key').NodeKey} node
 * @property {import('../journal/merge_operator').MergeChange} change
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
 * @param {MergeFold | undefined} fold
 * @returns {boolean | undefined} undefined for a node without a merge operator
 */
function mergeOccurrenceMatches(entry, fold) {
    const target = entry.target;
    const operator = target === undefined ? undefined : mergeOperatorOf(target.nodeKey);
    if (target === undefined || operator === undefined) {
        return undefined;
    }
    const winner = selectedValueEventOf(entry);
    if (winner === undefined) {
        return false;
    }
    if (String(winner.nodeIdentifier) !== String(target.nodeIdentifier) || winner.createdAt !== target.createdAt) {
        return false;
    }
    // With no entry for a merge record to restate, the modification time is the head's own.
    return currentMergeEntries(fold, operator, winner).size > 0 || winner.modifiedAt === target.modifiedAt;
}

/**
 * The `MergeEvent` reset must author for one merge node, if any.
 *
 * The receiver's current entries are its fold over the selected `ValueEvent`'s
 * payload, or the fold alone when this pass authors a new `ValueEvent`, whose
 * payload is empty. The change turns them into the target value; when they
 * already hold it but the modification time differs, it restates one entry as
 * it stands, which changes no value and carries the time.
 * @param {ResetDomainEntry} entry
 * @param {MergeFold | undefined} fold - The receiver's fold with the import staged.
 * @param {boolean} valueAuthored - Whether this pass authors a `ValueEvent` for the node.
 * @returns {ResetMergeRequest | undefined}
 */
function mergeRequestOf(entry, fold, valueAuthored) {
    const target = entry.target;
    const operator = target === undefined ? undefined : mergeOperatorOf(target.nodeKey);
    if (target === undefined || operator === undefined) {
        return undefined;
    }
    const head = valueAuthored ? undefined : selectedValueEventOf(entry);
    const entries = currentMergeEntries(fold, operator, head);
    let change = mergeChangeToward(entries, operator, target.payload);
    if (change === undefined) {
        const current = head === undefined ? target.modifiedAt : foldedModifiedAt(fold, head);
        const [key] = [...entries.keys()].sort();
        const held = key === undefined ? undefined : entries.get(key);
        if (current === target.modifiedAt || key === undefined || held === undefined) {
            return undefined;
        }
        change = held.element === undefined
            ? { put: [], remove: [key] }
            : { put: [held.element], remove: [] };
    }
    return {
        kind: "merge",
        node: entry.selection === undefined ? target.nodeKey : entry.selection.nodeKey,
        change,
        modifiedAt: target.modifiedAt,
    };
}

module.exports = {
    mergeOccurrenceMatches,
    mergeRequestOf,
};
