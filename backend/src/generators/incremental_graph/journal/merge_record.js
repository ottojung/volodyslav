/**
 * The `MergeEvent` record class: one change to a node with a merge rule.
 *
 * The properties this class carries and the function which establishes them:
 *
 * - `kind` is `"merge"`, `id` is a `JournalRecordId`, `context` is a
 *   `JournalFrontier`, `authorityTime` is an `AuthorityTime` and `node` is a
 *   `NodeKey`;
 * - `change` is plain JSON (`./merge_contract.js` `isPlainJson`), a deeply frozen
 *   copy the record owns, or `null` for a record which changes no value and
 *   carries only its `modifiedAt` (a reset authors one when the receiver holds
 *   the target's value at another modification time);
 * - `modifiedAt` is a canonical whole-millisecond instant and `reason` is one of
 *   `MERGE_REASONS`.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through `makeMergeEvent(fields, change,
 *   modifiedAt, reason)`, which validates the shared semantic body with
 *   `readSemanticEventBase`, rejects a change which is not plain JSON, rejects a
 *   timestamp `isCanonicalTimestamp` rejects and a reason outside
 *   `MERGE_REASONS`, and stores a deeply frozen copy of the change.
 *
 * A merge record carries a change, never the whole value. What the change means
 * is the node's merge rule's to decide: the Journal does not read it, and
 * replay rejects a merge record whose change the rule does not accept. A merge
 * record of a node without a rule in the running schema counts only for its
 * coverage and time (`./merge_fold.js`).
 */

const { makeJournalRecordValidationError } = require("./errors");
const { deepFrozenCopy } = require("./immutable");
const { isPlainJson } = require("./merge_contract");
const { isCanonicalTimestamp, readEnumMember } = require("./record_fields");
const { readSemanticEventBase } = require("./semantic_base");
const { journalRecordIdToString } = require("./types");

/** @typedef {import('./errors').AnyJournalError} JournalError */
/** @typedef {import('./semantic_base').SemanticEventFields} SemanticEventFields */
/** @typedef {import('./semantic_base').ResolvedEventFields} ResolvedEventFields */

const MERGE_REASONS = ["operation", "bootstrap", "reset", "migration"];

class MergeEventClass {
    /** @type {"merge"} */
    kind = "merge";

    /**
     * @param {ResolvedEventFields} base
     * @param {unknown} change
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
    if (!isPlainJson(change)) {
        return makeJournalRecordValidationError("a merge change must be plain JSON or null", label);
    }
    if (!isCanonicalTimestamp(modifiedAt)) {
        return makeJournalRecordValidationError("modifiedAt must be a canonical whole-millisecond instant", label);
    }
    const readReason = readEnumMember(label, MERGE_REASONS, reason);
    if (!readReason.ok) {
        return readReason.error;
    }
    const ownedChange = deepFrozenCopy(change);
    return Object.freeze(new MergeEventClass(read.base, ownedChange, modifiedAt, readReason.value));
}

module.exports = {
    MERGE_REASONS,
    isMergeEvent,
    makeMergeEvent,
};
