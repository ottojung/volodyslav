/**
 * The shared body of every semantic event: its id, context, authority time and
 * node, validated once for every record class which carries them.
 */

const { makeJournalRecordValidationError } = require("./errors");
const { isNodeKey, ownedNodeKey } = require("./basis");
const { isPlainRecord, readRecordId } = require("./record_fields");
const {
    isAuthorityTime,
    isJournalFrontier,
    isJournalRecordId,
    journalRecordIdToString,
} = require("./types");

/** @typedef {import('./errors').AnyJournalError} JournalError */
/** @typedef {import('./types').AuthorityTime} AuthorityTime */
/** @typedef {import('./types').JournalFrontier} JournalFrontier */
/** @typedef {import('./types').JournalRecordId} JournalRecordId */
/** @typedef {import('./types').NodeKey} NodeKey */

/**
 * The fields every semantic event carries, before its kind-specific body.
 * @typedef {object} SemanticEventFields
 * @property {JournalRecordId | string} id
 * @property {JournalFrontier} context
 * @property {AuthorityTime} authorityTime
 * @property {NodeKey} node
 */

/**
 * The shared body of a semantic event with its id already resolved.
 * @typedef {object} ResolvedEventFields
 * @property {JournalRecordId} id
 * @property {JournalFrontier} context
 * @property {AuthorityTime} authorityTime
 * @property {NodeKey} node
 */

/**
 * Validate the shared body of a semantic event.
 * @param {SemanticEventFields} fields
 * @returns {{ok: true, base: ResolvedEventFields} | {ok: false, error: JournalError}}
 */
function readSemanticEventBase(fields) {
    if (!isPlainRecord(fields)) {
        return {
            ok: false,
            error: makeJournalRecordValidationError("record is not an object", "unknown"),
        };
    }
    const id = readRecordId(fields.id, "unknown");
    if (!isJournalRecordId(id)) {
        return { ok: false, error: id };
    }
    const label = journalRecordIdToString(id);
    if (!isJournalFrontier(fields.context)) {
        return {
            ok: false,
            error: makeJournalRecordValidationError(
                "context is missing or is not a journal frontier",
                label
            ),
        };
    }
    if (!isAuthorityTime(fields.authorityTime)) {
        return {
            ok: false,
            error: makeJournalRecordValidationError(
                "authority time is missing or malformed",
                label
            ),
        };
    }
    if (!isNodeKey(fields.node)) {
        return {
            ok: false,
            error: makeJournalRecordValidationError("node is missing or is not a node key", label),
        };
    }
    return {
        ok: true,
        base: {
            id,
            context: fields.context,
            authorityTime: fields.authorityTime,
            node: ownedNodeKey(fields.node),
        },
    };
}

module.exports = {
    readSemanticEventBase,
};
