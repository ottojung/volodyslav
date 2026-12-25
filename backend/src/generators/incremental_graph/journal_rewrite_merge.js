/**
 * The parts of the whole-history rewrite (`journal_rewrite.js`) which a merge
 * record needs: the rejection of a record with no target representation, and the
 * rewrite of one merge record.
 */

const {
    makeJournalVersionCompatibilityError,
    makeMergeEvent,
} = require("./journal");

/** @typedef {import('./journal/errors').AnyJournalError} AnyJournalError */
/** @typedef {import('./journal/records').JournalRecord} JournalRecord */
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
 * A merge record keeps its change: the change is its node's merge rule's to read,
 * and a node key rewrite does not change what the rule makes of it.
 * @param {import('./journal/merge_record').MergeEvent} source
 * @param {import('./journal/semantic_base').SemanticEventFields} fields
 * @returns {JournalRecord | CodecRejection}
 */
function rewriteMergeEvent(source, fields) {
    const event = makeMergeEvent(fields, source.change, source.modifiedAt, source.reason);
    return event instanceof Error ? noTargetRepresentation(source, event) : event;
}

module.exports = {
    noTargetRepresentation,
    rewriteMergeEvent,
};
