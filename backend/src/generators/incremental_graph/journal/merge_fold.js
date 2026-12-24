/**
 * The fold of a merge node's merge records: its current value.
 *
 * Merge records come in two ranks. An ordinary record (`reason` `"operation"`,
 * `"reset"` or `"migration"`) states a change a user operation, a reset or a
 * migration made. A legacy record (`reason` `"bootstrap"`) restates data a device
 * held before it had merge records, at the moment it upgraded or bootstrapped,
 * and so does the payload of the selected `ValueEvent`, the whole value a release
 * before merge operators wrote. Per key, an ordinary change outranks every legacy
 * one whatever their authorities, and within one rank the greater authority
 * (`authorityCompare`) wins. So a device which upgrades after another device has edited, deleted or
 * restored entries restates its old data below those edits instead of undoing them.
 *
 * The rule is still a per-key maximum under one total order (rank first, then
 * authority), so the fold is commutative, associative and idempotent. The fold
 * keeps, per key, the greatest-authority record of each rank, with its put element
 * (or that it removed the key): `entries` for the ordinary rank and `legacy` for
 * the legacy rank. A key's winner is its ordinary entry when it has one, else the
 * greater of its legacy entry and the head's payload. Admitting one more record
 * costs the size of its change, and admitting records in any order, or one record
 * twice, gives the same fold.
 *
 * Next to the per-key winners the fold keeps:
 *
 * - `floor`, the greatest-authority `DeleteEvent` of the node. A delete ends the
 *   node's value: only a merge record whose authority is greater than the floor
 *   counts, whatever its rank, so a node deleted and created again starts from
 *   nothing rather than reviving the elements of its earlier life. The floor
 *   filters each rank by authority, and each rank keeps its own greatest-authority
 *   record per key, so whatever a delete ends of one rank it ends of every lower-
 *   authority record of that rank too, and the fold stays order-independent and
 *   duplicate-tolerant;
 * - `coverage`, the greatest coordinate per writer among all admitted merge
 *   records, below the floor too, which is what a dependent's certificate has to
 *   have observed for its basis entry on this node to stay effective (counting
 *   the merges below the floor only makes the clause stricter, and keeps it a
 *   maximum which does not depend on admission order); and
 * - `latest`, the admitted merge record above the floor with the greatest
 *   authority, of either rank, whose `modifiedAt` is the node's modification time
 *   when it outranks the node's selected `ValueEvent`.
 *
 * A merge node's `ValueEvent`s decide whether the node exists and its `ValueId`,
 * `NodeIdentifier` and `createdAt`. The selected one's payload is the base of
 * the value (`currentMergeEntries`): each of its elements counts as a legacy put
 * at its authority, so an occurrence carrying a whole value, such as one written
 * before merge operators existed, keeps that value under replay. The selected
 * `ValueEvent` outranks every delete, so its payload is above the floor.
 */

const { authorityCompare } = require("./ordering");
const { canonicalMergeChange, mergeOperatorOf, uniqueByKeyLaterWins } = require("./merge_operator");
const { compareJournalSequence, journalAuthorToString } = require("./types");

/** @typedef {import('./merge_operator').MergeElement} MergeElement */
/** @typedef {import('./merge_operator').MergeOperator} MergeOperator */
/** @typedef {import('./merge_record').MergeEvent} MergeEvent */
/** @typedef {import('./types').AuthorityTime} AuthorityTime */
/** @typedef {import('./types').JournalRecordId} JournalRecordId */
/** @typedef {import('./types').JournalSequence} JournalSequence */
/** @typedef {import('../database/types').ComputedValue} ComputedValue */

/**
 * The part of a merge record which ranks it.
 * @typedef {object} MergeAuthority
 * @property {JournalRecordId} id
 * @property {AuthorityTime} authorityTime
 */

/**
 * The winning change of one key: the element its winner put, or `undefined`
 * when the winner removed the key.
 * @typedef {object} MergeEntry
 * @property {MergeAuthority} winner
 * @property {MergeElement | undefined} element
 */

/**
 * @typedef {object} MergeLatest
 * @property {MergeAuthority} winner
 * @property {string} modifiedAt
 */

/**
 * The fold of one merge node's admitted merge records.
 * @typedef {object} MergeFold
 * @property {Map<string, MergeEntry>} entries - Per key, the greatest-authority
 *   ordinary record above the floor.
 * @property {Map<string, MergeEntry>} legacy - Per key, the greatest-authority
 *   legacy record above the floor.
 * @property {MergeAuthority | undefined} floor - The greatest-authority delete of
 *   the node; only merge records above it count.
 * @property {Map<string, JournalSequence>} coverage - Writer name to the greatest
 *   coordinate of that writer's admitted merge records.
 * @property {MergeLatest | undefined} latest
 */

/**
 * @returns {MergeFold}
 */
function makeMergeFold() {
    return { entries: new Map(), legacy: new Map(), floor: undefined, coverage: new Map(), latest: undefined };
}

/**
 * The merge record reasons whose records restate data held before merge records:
 * `bootstrap`, which a bootstrap and the migration to merge records author for
 * that restatement (`../migration_merge.js`).
 */
const LEGACY_MERGE_REASONS = new Set(["bootstrap"]);

/**
 * Is a merge record of this reason of the legacy rank, below every ordinary one?
 * @param {string} reason
 * @returns {boolean}
 */
function isLegacyMergeReason(reason) {
    return LEGACY_MERGE_REASONS.has(reason);
}

/**
 * Offer one key's change to the fold; within its rank the greater authority wins.
 * @param {MergeFold} fold
 * @param {string} key
 * @param {MergeAuthority} winner
 * @param {MergeElement | undefined} element
 * @param {boolean} legacy - Whether the offering record is of the legacy rank.
 * @returns {boolean} whether the key's winner changed
 */
function offerEntry(fold, key, winner, element, legacy) {
    const rank = legacy ? fold.legacy : fold.entries;
    const existing = rank.get(key);
    if (existing !== undefined && authorityCompare(winner, existing.winner) <= 0) {
        return false;
    }
    rank.set(key, { winner, element });
    return !legacy || !fold.entries.has(key);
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
 * Raise the fold's latest record by one admitted merge record above the floor.
 * @param {MergeFold} fold
 * @param {MergeAuthority} winner
 * @param {string} modifiedAt
 */
function raiseMergeLatest(fold, winner, modifiedAt) {
    if (fold.latest === undefined || authorityCompare(winner, fold.latest.winner) > 0) {
        fold.latest = { winner, modifiedAt };
    }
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
 * Admit one `DeleteEvent` of a merge node: raise the floor, and drop every key
 * whose winner, and the latest record, the new floor outranks.
 * @param {MergeFold} fold
 * @param {MergeAuthority} deletion
 * @returns {Set<string>} the keys whose winning change the delete ended
 */
function admitMergeDelete(fold, deletion) {
    /** @type {Set<string>} */
    const ended = new Set();
    if (!isAboveFloor(fold, deletion)) {
        return ended;
    }
    fold.floor = deletion;
    for (const rank of [fold.entries, fold.legacy]) {
        for (const [key, entry] of rank) {
            if (!isAboveFloor(fold, entry.winner)) {
                rank.delete(key);
                ended.add(key);
            }
        }
    }
    if (fold.latest !== undefined && !isAboveFloor(fold, fold.latest.winner)) {
        fold.latest = undefined;
    }
    return ended;
}

/**
 * Admit one merge record into the fold of its node.
 * @param {MergeFold} fold
 * @param {MergeOperator} operator
 * @param {MergeEvent} record
 * @returns {Set<string>} the keys whose winning change this record became
 */
function admitMergeRecord(fold, operator, record) {
    const winner = { id: record.id, authorityTime: record.authorityTime };
    const legacy = isLegacyMergeReason(record.reason);
    /** @type {Set<string>} */
    const won = new Set();
    raiseMergeCoverage(fold, winner);
    if (!isAboveFloor(fold, winner)) {
        return won;
    }
    for (const element of record.change.put) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            throw new Error("a well-formed merge record put an element its node does not hold");
        }
        if (offerEntry(fold, key, winner, element, legacy)) {
            won.add(key);
        }
    }
    for (const key of record.change.remove) {
        if (offerEntry(fold, key, winner, undefined, legacy)) {
            won.add(key);
        }
    }
    raiseMergeLatest(fold, winner, record.modifiedAt);
    return won;
}

/**
 * The current entries of a merge node: per key, its ordinary winner when it has
 * one, else the greater-authority of its legacy winner and the selected
 * `ValueEvent`'s payload. Each element of that payload counts as a legacy put at
 * the `ValueEvent`'s authority, which is above the floor because the `ValueEvent`
 * is selected over every delete (a payload holding one key twice, as the release
 * before merge operators could write, counts the later element); a legacy merge record with greater authority, and
 * every ordinary merge record, still decide its keys. A node created by the graph
 * starts from an empty payload, so the base matters for an occurrence that carries
 * a whole value: one written before merge operators existed, or one that bootstrap
 * transports.
 * @param {MergeFold | undefined} fold
 * @param {MergeOperator} operator
 * @param {MergeHead | undefined} head - The selected `ValueEvent`, if any.
 * @returns {Map<string, MergeEntry>}
 */
function currentMergeEntries(fold, operator, head) {
    /** @type {Map<string, MergeEntry>} */
    const entries = new Map(fold === undefined ? [] : fold.legacy);
    const base = head === undefined ? undefined : operator.elementsOf(head.payload);
    if (head !== undefined && base !== undefined) {
        const winner = { id: head.id, authorityTime: head.authorityTime };
        for (const element of uniqueByKeyLaterWins(operator, base)) {
            const key = operator.keyOf(element);
            if (key === undefined) {
                continue;
            }
            const existing = entries.get(key);
            if (existing === undefined || authorityCompare(winner, existing.winner) > 0) {
                entries.set(key, { winner, element });
            }
        }
    }
    if (fold !== undefined) {
        for (const [key, entry] of fold.entries) {
            entries.set(key, entry);
        }
    }
    return entries;
}

/**
 * The selected `ValueEvent` of a merge node, as far as its value reads it.
 * @typedef {object} MergeHead
 * @property {JournalRecordId} id
 * @property {AuthorityTime} authorityTime
 * @property {ComputedValue} payload
 */

/**
 * The value holding the elements of every entry whose winning change is a put.
 * @param {Map<string, MergeEntry>} entries
 * @param {MergeOperator} operator
 * @returns {ComputedValue}
 */
function valueOfEntries(entries, operator) {
    /** @type {MergeElement[]} */
    const elements = [];
    for (const entry of entries.values()) {
        if (entry.element !== undefined) {
            elements.push(entry.element);
        }
    }
    return operator.valueOf(elements);
}

/**
 * The current value of a merge node.
 * @param {MergeFold | undefined} fold
 * @param {MergeOperator} operator
 * @param {MergeHead | undefined} [head] - The selected `ValueEvent`, whose payload is the base.
 * @returns {ComputedValue}
 */
function foldedValue(fold, operator, head) {
    return valueOfEntries(currentMergeEntries(fold, operator, head), operator);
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
 * The payload and modification time a selected `ValueEvent` projects with: the
 * fold's over the `ValueEvent`'s payload for a merge node, undefined for every
 * other node, whose occurrence fields are the `ValueEvent`'s own.
 * @param {import('./records').ValueEvent} valueEvent
 * @param {MergeFold | undefined} fold
 * @returns {{payload: ComputedValue, modifiedAt: string} | undefined}
 */
function mergedOccurrenceOf(valueEvent, fold) {
    const operator = mergeOperatorOf(valueEvent.node);
    if (operator === undefined) {
        return undefined;
    }
    return { payload: foldedValue(fold, operator, valueEvent), modifiedAt: foldedModifiedAt(fold, valueEvent) };
}

/**
 * The canonical change which turns `entries` into `target`: it puts every element
 * of `target` the entries do not hold as it is, and removes every key the entries
 * hold which `target` does not. Authored with an authority greater than every
 * record behind the entries, and of a rank no lower than any of them, it wins
 * every key it names, so they then hold exactly `target`. Undefined when they
 * already hold it.
 * @param {ReadonlyMap<string, MergeEntry>} entries - Per-key winners, as
 *   `currentMergeEntries` gives them.
 * @param {MergeOperator} operator
 * @param {ComputedValue} target
 * @returns {import('./merge_operator').MergeChange | undefined}
 */
function mergeChangeToward(entries, operator, target) {
    const wanted = operator.elementsOf(target);
    if (wanted === undefined) {
        throw new Error("the target value of " + operator.head + " is not a value of it");
    }
    /** @type {Set<string>} */
    const wantedKeys = new Set();
    /** @type {MergeElement[]} */
    const put = [];
    for (const element of wanted) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            throw new Error("the target value of " + operator.head + " holds an element it cannot key");
        }
        wantedKeys.add(key);
        const held = entries.get(key);
        if (held === undefined || held.element === undefined || !operator.sameElement(held.element, element)) {
            put.push(element);
        }
    }
    /** @type {string[]} */
    const remove = [];
    for (const [key, held] of entries) {
        if (held.element !== undefined && !wantedKeys.has(key)) {
            remove.push(key);
        }
    }
    if (put.length === 0 && remove.length === 0) {
        return undefined;
    }
    return canonicalMergeChange(operator, put, remove);
}

module.exports = {
    isLegacyMergeReason,
    admitMergeDelete,
    currentMergeEntries,
    mergeChangeToward,
    admitMergeRecord,
    mergedOccurrenceOf,
    foldedModifiedAt,
    foldedValue,
    makeMergeFold,
    offerEntry,
    raiseMergeCoverage,
    raiseMergeLatest,
};
