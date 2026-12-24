/**
 * Merge stamps: the order in which the changes of a merge node's merge records
 * win over each other.
 *
 * The Journal hands every change of a merge record to the node's merge rule
 * (`./merge_contract.js`) together with a stamp. A stamp is plain JSON, built from
 * the record's Journal data only, and the rule compares stamps with
 * `compareMergeStamps` and nothing else, so a rule never reads a record's reason,
 * author or authority time.
 *
 * The order has two ranks. A record with reason `bootstrap` restates data a device
 * held before it had merge records, and so does the payload of a merge node's
 * selected `ValueEvent`; both are of the restatement rank. Every other record
 * states a change an operation, a reset or a migration made, and is of the
 * ordinary rank. Every ordinary stamp is greater than every restatement stamp, and
 * within one rank the greater authority (`./ordering.js` `authorityCompare`) is
 * the greater stamp. So the order is total, and two records have equal stamps only
 * when they are one record.
 *
 * A stamp is the tuple `[rank, physical, logical, author, sequence]`: the rank (0
 * for a restatement, 1 for an ordinary change), the record's authority time and
 * its id, with the arbitrary-precision coordinates as their canonical decimal
 * text.
 */

const { journalAuthorToString, journalSequenceToString } = require("./types");

/** @typedef {import('./types').AuthorityTime} AuthorityTime */
/** @typedef {import('./types').JournalRecordId} JournalRecordId */

/**
 * The properties that this type carries are:
 * - it is a frozen five-element array `[rank, physical, logical, author,
 *   sequence]` whose rank is 0 or 1, whose physical time is a non-negative safe
 *   integer and whose logical time and sequence are canonical decimal text.
 *
 * The proof of those properties is guaranteed by:
 * - This typedef cannot enforce the property by construction, so every function
 *   that returns it is part of the proof. The return sites are:
 *   - `mergeStampOf(record)`: builds it from a record's validated `AuthorityTime`
 *     and `JournalRecordId`, whose coordinates are canonical by their classes.
 *   - `readMergeStamp(value)`: returns a stamp only after checking every element
 *     against the same rules.
 * @typedef {ReadonlyArray<number | string>} MergeStamp
 */

/** The merge record reasons of the restatement rank. */
const RESTATEMENT_REASONS = new Set(["bootstrap"]);

const DECIMAL = /^(0|[1-9][0-9]*)$/;

/**
 * Is a merge record of this reason of the restatement rank, below every ordinary
 * one?
 * @param {string} reason
 * @returns {boolean}
 */
function isRestatementReason(reason) {
    return RESTATEMENT_REASONS.has(reason);
}

/**
 * The stamp of a record, or of a merge node's selected `ValueEvent`'s payload
 * (`reason` `bootstrap`, a restatement).
 * @param {{id: JournalRecordId, authorityTime: AuthorityTime}} record
 * @param {string} reason
 * @returns {MergeStamp}
 */
function mergeStampOf(record, reason) {
    return Object.freeze([
        isRestatementReason(reason) ? 0 : 1,
        record.authorityTime.physical,
        journalSequenceToString(record.authorityTime.logical),
        journalAuthorToString(record.id.author),
        journalSequenceToString(record.id.sequence),
    ]);
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareDecimal(left, right) {
    if (left.length !== right.length) {
        return left.length - right.length;
    }
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareText(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The merge order: negative when `left` loses to `right`, positive when it wins,
 * zero for the stamp of one record.
 * @param {MergeStamp} left
 * @param {MergeStamp} right
 * @returns {number}
 */
function compareMergeStamps(left, right) {
    const byRank = Number(left[0]) - Number(right[0]);
    if (byRank !== 0) {
        return byRank;
    }
    const byPhysical = Number(left[1]) - Number(right[1]);
    if (byPhysical !== 0) {
        return byPhysical;
    }
    const byLogical = compareDecimal(String(left[2]), String(right[2]));
    if (byLogical !== 0) {
        return byLogical;
    }
    const byAuthor = compareText(String(left[3]), String(right[3]));
    if (byAuthor !== 0) {
        return byAuthor;
    }
    return compareDecimal(String(left[4]), String(right[4]));
}

/**
 * Read a stamp back from plain JSON, as a merge rule that keeps stamps in its
 * state reads them, or undefined for a value which is not a stamp.
 * @param {unknown} value
 * @returns {MergeStamp | undefined}
 */
function readMergeStamp(value) {
    if (!Array.isArray(value) || value.length !== 5) {
        return undefined;
    }
    const [rank, physical, logical, author, sequence] = value;
    if ((rank !== 0 && rank !== 1) || !Number.isSafeInteger(physical) || Number(physical) < 0) {
        return undefined;
    }
    if (typeof logical !== "string" || !DECIMAL.test(logical) || typeof author !== "string" ||
        typeof sequence !== "string" || !DECIMAL.test(sequence)) {
        return undefined;
    }
    return Object.freeze([rank, Number(physical), logical, author, sequence]);
}

/**
 * A stamp of `rank` greater than every one of `stamps` of that rank: for a change
 * that is about to be authored with an authority greater than every record behind
 * `stamps`, so that a rule can be asked what the change would leave before the
 * Journal has allocated its authority.
 * @param {ReadonlyArray<MergeStamp>} stamps
 * @param {string} reason
 * @returns {MergeStamp}
 */
function mergeStampAbove(stamps, reason) {
    let physical = 0;
    for (const stamp of stamps) {
        physical = Math.max(physical, Number(stamp[1]));
    }
    return Object.freeze([isRestatementReason(reason) ? 0 : 1, physical + 1, "0", "", "1"]);
}

module.exports = {
    compareMergeStamps,
    isRestatementReason,
    mergeStampAbove,
    mergeStampOf,
    readMergeStamp,
};
