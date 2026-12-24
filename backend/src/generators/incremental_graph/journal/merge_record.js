/**
 * The `MergeEvent` record class: one change to a node with a merge operator.
 *
 * The properties this class carries and the function which establishes them:
 *
 * - `kind` is `"merge"`, `id` is a `JournalRecordId`, `context` is a
 *   `JournalFrontier`, `authorityTime` is an `AuthorityTime` and `node` is a
 *   `NodeKey` with a merge operator (`./merge_operator.js`);
 * - `change` is a canonical change of that operator: at least one key, `put`
 *   ordered by key, `remove` ascending, every key at most once, every put element
 *   one the node holds. It is a deeply frozen copy the record owns;
 * - `modifiedAt` is a canonical whole-millisecond instant and `reason` is one of
 *   `MERGE_REASONS`.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through `makeMergeEvent(fields, change,
 *   modifiedAt, reason)`, which validates the shared semantic body with
 *   `readSemanticEventBase`, rejects a node without a merge operator, rejects a
 *   change `mergeChangeViolation` rejects, rejects a timestamp
 *   `isCanonicalTimestamp` rejects and a reason outside `MERGE_REASONS`, and
 *   stores a deeply frozen copy of the change.
 *
 * A merge record carries the change, never the whole value: the value of a merge
 * node is the fold of all its merge records (`./merge_fold.js`).
 */

const { makeJournalRecordValidationError } = require("./errors");
const { deepFrozenCopy } = require("./immutable");
const { mergeChangeViolation, mergeOperatorOf } = require("./merge_operator");
const { isCanonicalTimestamp, readEnumMember } = require("./record_fields");
const { readSemanticEventBase } = require("./semantic_base");
const { journalRecordIdToString } = require("./types");

/** @typedef {import('./errors').AnyJournalError} JournalError */
/** @typedef {import('./merge_operator').MergeChange} MergeChange */
/** @typedef {import('./semantic_base').SemanticEventFields} SemanticEventFields */
/** @typedef {import('./semantic_base').ResolvedEventFields} ResolvedEventFields */

const MERGE_REASONS = ["operation", "bootstrap", "reset", "migration"];

class MergeEventClass {
    /** @type {"merge"} */
    kind = "merge";

    /**
     * @param {ResolvedEventFields} base
     * @param {MergeChange} change
     * @param {string} modifiedAt
     * @param {string} reason
     */
    constructor(base, change, modifiedAt, reason) {
        this.id = base.id;
        this.context = base.context;
        this.authorityTime = base.authorityTime;
        this.node = base.node;
        this.change = change;
        this.modifiedAt = modifiedAt;
        this.reason = reason;
    }
}

/** @typedef {MergeEventClass} MergeEvent */

/**
 * @param {unknown} value
 * @returns {value is MergeEvent}
 */
function isMergeEvent(value) {
    return value instanceof MergeEventClass;
}

/**
 * @param {SemanticEventFields} fields
 * @param {unknown} change
 * @param {unknown} modifiedAt
 * @param {unknown} reason
 * @returns {MergeEvent | JournalError}
 */
function makeMergeEvent(fields, change, modifiedAt, reason) {
    const read = readSemanticEventBase(fields);
    if (!read.ok) {
        return read.error;
    }
    const label = journalRecordIdToString(read.base.id);
    const operator = mergeOperatorOf(read.base.node);
    if (operator === undefined) {
        return makeJournalRecordValidationError("a merge record names a node without a merge operator", label);
    }
    const violation = mergeChangeViolation(operator, change);
    if (violation !== undefined) {
        return makeJournalRecordValidationError(violation, label);
    }
    if (!isCanonicalTimestamp(modifiedAt)) {
        return makeJournalRecordValidationError("modifiedAt must be a canonical whole-millisecond instant", label);
    }
    const readReason = readEnumMember(label, MERGE_REASONS, reason);
    if (!readReason.ok) {
        return readReason.error;
    }
    const owned = deepFrozenCopy(change);
    if (typeof owned !== "object" || owned === null || !("put" in owned) || !("remove" in owned)) {
        return makeJournalRecordValidationError("merge change did not survive being copied", label);
    }
    /** @type {MergeChange} */
    const ownedChange = {
        put: Array.isArray(owned.put) ? owned.put : [],
        remove: Array.isArray(owned.remove) ? owned.remove : [],
    };
    Object.freeze(ownedChange);
    return Object.freeze(new MergeEventClass(read.base, ownedChange, modifiedAt, readReason.value));
}

module.exports = {
    MERGE_REASONS,
    isMergeEvent,
    makeMergeEvent,
};
