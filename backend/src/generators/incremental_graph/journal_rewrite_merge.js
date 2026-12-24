/**
 * The parts of the whole-history rewrite (`journal_rewrite.js`) which a merge
 * record needs: the rejection of a record with no target representation, and the
 * rewrite of one merge record.
 */

const {
    canonicalMergeChange,
    makeJournalVersionCompatibilityError,
    makeMergeEvent,
    mergeOperatorOf,
    nodeKeyToCanonicalString,
} = require("./journal");

/** @typedef {import('./journal/errors').AnyJournalError} AnyJournalError */
/** @typedef {import('./journal/records').JournalRecord} JournalRecord */
/** @typedef {import('./database/node_key').NodeKey} NodeKey */
/** @typedef {import('./database/types').ComputedValue} ComputedValue */
/** @typedef {import('./migration_codec').CodecRejection} CodecRejection */

/**
 * The rejection §9a requires for a record the current-format constructors refused
 * after the codec rewrote it.
 * @param {import('./journal/records').JournalRecord} record
 * @param {AnyJournalError} error
 * @returns {CodecRejection}
 */
function noTargetRepresentation(record, error) {
    return makeJournalVersionCompatibilityError(
        "retained journal record " + String(record.id) + " has no deterministic target " +
            "representation: " + error.message,
        "a target representation of " + String(record.id),
        "none"
    );
}

/**
 * A merge record's put elements are rewritten as the value of its node holding
 * exactly them, so one payload rewrite serves both record kinds.
 * @param {import('./journal/merge_record').MergeEvent} source
 * @param {import('./journal/semantic_base').SemanticEventFields} fields
 * @param {(node: NodeKey, value: ComputedValue) => ComputedValue | CodecRejection} payload
 * @returns {JournalRecord | CodecRejection}
 */
function rewriteMergeEvent(source, fields, payload) {
    const sourceOperator = mergeOperatorOf(source.node);
    const targetOperator = mergeOperatorOf(fields.node);
    if (sourceOperator === undefined || targetOperator === undefined) {
        return noTargetRepresentation(source, makeJournalVersionCompatibilityError(
            "the target node of a merge record has no merge operator",
            "a merge node", nodeKeyToCanonicalString(fields.node)
        ));
    }
    const rewritten = payload(source.node, sourceOperator.valueOf(source.change.put));
    if (rewritten instanceof Error) {
        return rewritten;
    }
    const put = targetOperator.elementsOf(rewritten);
    if (put === undefined) {
        return noTargetRepresentation(source, makeJournalVersionCompatibilityError(
            "a merge record's rewritten elements are not a value of its target node",
            "a merge node value", String(rewritten.type)
        ));
    }
    const event = makeMergeEvent(
        fields, canonicalMergeChange(targetOperator, put, source.change.remove), source.modifiedAt, source.reason
    );
    return event instanceof Error ? noTargetRepresentation(source, event) : event;
}

module.exports = {
    noTargetRepresentation,
    rewriteMergeEvent,
};
