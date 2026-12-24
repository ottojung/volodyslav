/**
 * The fold of a merge node's merge records: what its value is made of.
 *
 * A node with a merge rule (`./merge_contract.js`) is written as changes, and its
 * value is what the rule makes of them. The Journal decides which changes count
 * and with which stamp (`./merge_stamp.js`); the rule decides what they mean. Per
 * merge node the fold keeps:
 *
 * - `floor`, the greatest-authority `DeleteEvent` of the node. A delete ends the
 *   node's value: only a merge record whose authority is greater than the floor
 *   counts, so a node deleted and created again starts from nothing rather than
 *   reviving the changes of its earlier life. When the floor rises, the changes it
 *   ends are taken out by admitting the remaining ones again into a new state;
 * - `merges`, every admitted merge record above the floor, by record id, so one
 *   record admitted twice counts once and a rising floor can rebuild the state;
 * - `state`, the rule's state holding the changes of `merges` except those still
 *   `pending`, which are admitted in one batch when the state is next read;
 * - `coverage`, the greatest coordinate per writer among all admitted merge
 *   records, below the floor too, which is what a dependent's certificate has to
 *   have observed for its basis entry on this node to stay effective (counting
 *   the merges below the floor only makes the clause stricter, and keeps it a
 *   maximum which does not depend on admission order); and
 * - `latest`, the admitted merge record above the floor with the greatest
 *   authority, whose `modifiedAt` is the node's modification time when it
 *   outranks the node's selected `ValueEvent`.
 *
 * A merge record whose change is `null` carries only its `modifiedAt`: it counts
 * for `coverage` and `latest`, and the rule never sees it.
 *
 * A merge record of a node which has no merge rule in the running schema (one whose
 * family a later release removed or renamed, whose history the Journal still
 * carries) is read the same way: it counts for `coverage` and `latest`, no change
 * is admitted, and the node, if present, holds its selected `ValueEvent`'s payload
 * (`admitUnruledMergeRecord`). Replay never refuses such a record, so a release
 * can drop a merge node and still replay and migrate the history it carries.
 *
 * A merge node's `ValueEvent`s decide whether the node exists and its `ValueId`,
 * `NodeIdentifier` and `createdAt`. The selected one's payload is restated under
 * the changes: `toward(undefined, payload)` is admitted with the `ValueEvent`'s
 * own stamp of the restatement rank, so an occurrence carrying a whole value,
 * such as one written before the node had merge records or one a bootstrap
 * transports, keeps that value under replay. The selected `ValueEvent` outranks
 * every delete, so its payload is above the floor.
 */

const { authorityCompare } = require("./ordering");
const { isJournalProjectionError, makeJournalProjectionError } = require("./errors");
const { mergeStampOf } = require("./merge_stamp");
const { compareJournalSequence, journalAuthorToString, journalRecordIdToString } = require("./types");

/** @typedef {import('./merge_contract').NodeMerge} NodeMerge */
/** @typedef {import('./merge_contract').StampedChange} StampedChange */
/** @typedef {import('./merge_record').MergeEvent} MergeEvent */
/** @typedef {import('./types').AuthorityTime} AuthorityTime */
/** @typedef {import('./types').JournalRecordId} JournalRecordId */
/** @typedef {import('./types').JournalSequence} JournalSequence */
/** @typedef {import('./types').NodeKey} NodeKey */
/** @typedef {import('../database/types').ComputedValue} ComputedValue */

/**
 * The part of a record which ranks it.
 * @typedef {object} MergeAuthority
 * @property {JournalRecordId} id
 * @property {AuthorityTime} authorityTime
 */

/**
 * One admitted merge record, as far as the fold reads it.
 * @typedef {object} AdmittedMerge
 * @property {MergeAuthority} winner
 * @property {string} reason
 * @property {unknown} change - `null` for a record which carries only its time.
 * @property {string} modifiedAt
 */

/**
 * @typedef {object} MergeLatest
 * @property {MergeAuthority} winner
 * @property {string} modifiedAt
 */

/**
 * The fold of one merge node's admitted merge records.
 * @typedef {object} MergeFold
 * @property {MergeAuthority | undefined} floor
 * @property {Map<string, JournalSequence>} coverage - Writer name to the greatest
 *   coordinate of that writer's admitted merge records.
 * @property {Map<string, AdmittedMerge>} merges - The admitted merge records above
 *   the floor, by record id.
 * @property {Map<string, AdmittedMerge>} pending - The members of `merges` which
 *   `state` does not hold yet.
 * @property {unknown} state - The rule's state of the members of `merges` which
 *   are not pending.
 * @property {MergeLatest | undefined} latest
 */

/**
 * The selected `ValueEvent` of a merge node, as far as its value reads it.
 * @typedef {object} MergeHead
 * @property {JournalRecordId} id
 * @property {AuthorityTime} authorityTime
 * @property {ComputedValue} payload
 */

/**
 * @returns {MergeFold}
 */
function makeMergeFold() {
    return {
        floor: undefined,
        coverage: new Map(),
        merges: new Map(),
        pending: new Map(),
        state: undefined,
        latest: undefined,
    };
}

/**
 * A copy of a fold which admits further records without changing the original.
 * The rule's state is shared: a rule never changes a state it is handed.
 * @param {MergeFold} fold
 * @returns {MergeFold}
 */
function forkMergeFold(fold) {
    return {
        floor: fold.floor,
        coverage: new Map(fold.coverage),
        merges: new Map(fold.merges),
        pending: new Map(fold.pending),
        state: fold.state,
        latest: fold.latest,
    };
}

/**
 * Is a merge record of this authority above the fold's floor, so that it counts?
 * @param {MergeFold} fold
 * @param {MergeAuthority} winner
 * @returns {boolean}
 */
function isAboveFloor(fold, winner) {
    return fold.floor === undefined || authorityCompare(winner, fold.floor) > 0;
}

/**
 * The admitted merge record above the floor with the greatest authority.
 * @param {Iterable<AdmittedMerge>} merges
 * @returns {MergeLatest | undefined}
 */
function latestOf(merges) {
    /** @type {MergeLatest | undefined} */
    let latest;
    for (const merge of merges) {
        if (latest === undefined || authorityCompare(merge.winner, latest.winner) > 0) {
            latest = { winner: merge.winner, modifiedAt: merge.modifiedAt };
        }
    }
    return latest;
}

/**
 * Raise the fold's coverage by one admitted merge record, whether or not it is
 * above the floor.
 * @param {MergeFold} fold
 * @param {MergeAuthority} winner
 */
function raiseMergeCoverage(fold, winner) {
    const name = journalAuthorToString(winner.id.author);
    const current = fold.coverage.get(name);
    if (current === undefined || compareJournalSequence(winner.id.sequence, current) > 0) {
        fold.coverage.set(name, winner.id.sequence);
    }
}

/**
 * Admit one admitted merge record into the fold of its node.
 * @param {MergeFold} fold
 * @param {AdmittedMerge} merge
 */
function admitMerge(fold, merge) {
    raiseMergeCoverage(fold, merge.winner);
    if (!isAboveFloor(fold, merge.winner)) {
        return;
    }
    const id = journalRecordIdToString(merge.winner.id);
    if (fold.merges.has(id)) {
        return;
    }
    fold.merges.set(id, merge);
    fold.pending.set(id, merge);
    if (fold.latest === undefined || authorityCompare(merge.winner, fold.latest.winner) > 0) {
        fold.latest = { winner: merge.winner, modifiedAt: merge.modifiedAt };
    }
}

/**
 * Admit one merge record into the fold of its node.
 * @param {MergeFold} fold
 * @param {MergeEvent} record
 */
function admitMergeRecord(fold, record) {
    admitMerge(fold, {
        winner: { id: record.id, authorityTime: record.authorityTime },
        reason: record.reason,
        change: record.change,
        modifiedAt: record.modifiedAt,
    });
}

/**
 * Admit one merge record of a node which has no merge rule in the running schema,
 * such as one whose family a later release removed or renamed. Its changes mean
 * nothing without a rule, so none is kept: the record counts for the fold's
 * `coverage` and `latest` only, and the fold keeps just the one greatest-authority
 * record, carrying only its time, which is what `latest` is read back from. Such a
 * fold has no floor: a merge record a delete outranks is outranked by the node's
 * selected `ValueEvent` too, so leaving it in `latest` changes no modification time.
 * @param {MergeFold} fold
 * @param {MergeEvent} record
 */
function admitUnruledMergeRecord(fold, record) {
    const winner = { id: record.id, authorityTime: record.authorityTime };
    raiseMergeCoverage(fold, winner);
    if (fold.latest !== undefined && authorityCompare(winner, fold.latest.winner) <= 0) {
        return;
    }
    fold.latest = { winner, modifiedAt: record.modifiedAt };
    fold.merges = new Map([[
        journalRecordIdToString(record.id),
        { winner, reason: record.reason, change: null, modifiedAt: record.modifiedAt },
    ]]);
}

/**
 * Admit one `DeleteEvent` of a merge node: raise the floor, and take out every
 * merge record the new floor outranks. When the rule's state already holds one
 * of them, the state is rebuilt from the records that remain.
 * @param {MergeFold} fold
 * @param {MergeAuthority} deletion
 */
function admitMergeDelete(fold, deletion) {
    if (!isAboveFloor(fold, deletion)) {
        return;
    }
    fold.floor = deletion;
    let rebuild = false;
    for (const [id, merge] of fold.merges) {
        if (!isAboveFloor(fold, merge.winner)) {
            fold.merges.delete(id);
            rebuild = rebuild || !fold.pending.delete(id);
        }
    }
    if (rebuild) {
        fold.state = undefined;
        fold.pending = new Map(fold.merges);
    }
    if (fold.latest !== undefined && !isAboveFloor(fold, fold.latest.winner)) {
        fold.latest = latestOf(fold.merges.values());
    }
}

/**
 * The stamped changes of some admitted merge records, leaving out those which
 * carry only their time.
 * @param {Iterable<AdmittedMerge>} merges
 * @returns {Array<StampedChange>}
 */
function stampedChangesOf(merges) {
    /** @type {Array<StampedChange>} */
    const changes = [];
    for (const merge of merges) {
        if (merge.change !== null) {
            changes.push({ stamp: mergeStampOf(merge.winner, merge.reason), change: merge.change });
        }
    }
    return changes;
}

/**
 * Hand `changes` to the rule, turning a change it does not accept into a
 * projection error.
 * @param {NodeMerge} merge
 * @param {unknown} state
 * @param {ReadonlyArray<StampedChange>} changes
 * @param {string} nodeKeyString
 * @returns {unknown}
 */
function admitChanges(merge, state, changes, nodeKeyString) {
    if (changes.length === 0) {
        return state;
    }
    try {
        return merge.admit(state, changes);
    } catch (error) {
        throw makeJournalProjectionError(
            "a merge record's change is not one its node's merge rule accepts: " +
                (error instanceof Error ? error.message : String(error)),
            nodeKeyString
        );
    }
}

/**
 * The change restating a selected `ValueEvent`'s whole payload, turning a payload
 * the rule cannot restate into a projection error.
 * @param {NodeMerge} merge
 * @param {ComputedValue} payload
 * @param {string} nodeKeyString
 * @returns {unknown}
 */
function restatementOf(merge, payload, nodeKeyString) {
    try {
        return merge.toward(undefined, payload);
    } catch (error) {
        throw makeJournalProjectionError(
            "a merge node's selected ValueEvent carries a payload its merge rule cannot restate: " +
                (error instanceof Error ? error.message : String(error)),
            nodeKeyString
        );
    }
}

/**
 * The rule's state of every admitted merge record above the floor, admitting the
 * pending ones first. Throws a `JournalProjectionError` when the rule refuses a
 * change.
 * @param {MergeFold | undefined} fold
 * @param {NodeMerge} merge
 * @param {string} nodeKeyString
 * @returns {unknown}
 */
function mergeStateOf(fold, merge, nodeKeyString) {
    if (fold === undefined) {
        return undefined;
    }
    if (fold.pending.size > 0) {
        fold.state = admitChanges(merge, fold.state, stampedChangesOf(fold.pending.values()), nodeKeyString);
        fold.pending = new Map();
    }
    return fold.state;
}

/**
 * The rule's state of a merge node's current value: the fold's state with the
 * selected `ValueEvent`'s payload restated under it. Throws a
 * `JournalProjectionError` when the rule refuses a change or the payload.
 * @param {MergeFold | undefined} fold
 * @param {NodeMerge} merge
 * @param {MergeHead | undefined} head - The selected `ValueEvent`, if any.
 * @param {string} nodeKeyString
 * @returns {unknown}
 */
function currentMergeState(fold, merge, head, nodeKeyString) {
    const state = mergeStateOf(fold, merge, nodeKeyString);
    if (head === undefined) {
        return state;
    }
    const base = restatementOf(merge, head.payload, nodeKeyString);
    if (base === undefined) {
        return state;
    }
    return admitChanges(merge, state, [{ stamp: mergeStampOf(head, "bootstrap"), change: base }], nodeKeyString);
}

/**
 * The modification time of a merge node: the latest merge record's, when it
 * outranks the selected `ValueEvent`, else the `ValueEvent`'s.
 * @param {MergeFold | undefined} fold
 * @param {{id: JournalRecordId, authorityTime: AuthorityTime, modifiedAt: string}} head
 * @returns {string}
 */
function foldedModifiedAt(fold, head) {
    if (fold === undefined || fold.latest === undefined) {
        return head.modifiedAt;
    }
    return authorityCompare(fold.latest.winner, head) > 0 ? fold.latest.modifiedAt : head.modifiedAt;
}

/**
 * The payload and modification time a selected `ValueEvent` of a merge node
 * projects with.
 * @param {import('./records').ValueEvent} valueEvent
 * @param {MergeFold | undefined} fold
 * @param {NodeMerge} merge
 * @param {string} nodeKeyString
 * @returns {{payload: ComputedValue, modifiedAt: string}}
 */
function mergedOccurrenceOf(valueEvent, fold, merge, nodeKeyString) {
    const state = currentMergeState(fold, merge, valueEvent, nodeKeyString);
    return { payload: merge.valueOf(state), modifiedAt: foldedModifiedAt(fold, valueEvent) };
}

/**
 * The payload and modification time a selected `ValueEvent` projects with: the
 * fold's for a node with a merge rule; for a node without one which has merge
 * records, the `ValueEvent`'s payload with the fold's modification time; undefined
 * for every other node, whose occurrence fields are the `ValueEvent`'s own; or the
 * projection error of a change the rule refuses.
 * @param {import('./records').ValueEvent} valueEvent
 * @param {MergeFold | undefined} fold
 * @param {import('./merge_contract').MergeOf} mergeOf
 * @param {string} nodeKeyString
 * @returns {{payload: ComputedValue, modifiedAt: string} | undefined | import('./errors').AnyJournalError}
 */
function projectedMergeOccurrence(valueEvent, fold, mergeOf, nodeKeyString) {
    const merge = mergeOf(valueEvent.node);
    if (merge === undefined) {
        // A node without a merge rule whose history has merge records holds its
        // selected `ValueEvent`'s payload; its merge records still count for its
        // modification time.
        return fold === undefined
            ? undefined
            : { payload: valueEvent.payload, modifiedAt: foldedModifiedAt(fold, valueEvent) };
    }
    try {
        return mergedOccurrenceOf(valueEvent, fold, merge, nodeKeyString);
    } catch (error) {
        if (isJournalProjectionError(error)) {
            return error;
        }
        throw error;
    }
}

module.exports = {
    projectedMergeOccurrence,
    admitMerge,
    admitMergeDelete,
    admitMergeRecord,
    admitUnruledMergeRecord,
    currentMergeState,
    foldedModifiedAt,
    forkMergeFold,
    makeMergeFold,
    mergeStateOf,
    mergedOccurrenceOf,
};
