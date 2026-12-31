/**
 * The oracle's head view (`HeadSelection` per node) of a retained replay state.
 *
 * The state keeps head headers (`head_header.js`) and, for a step that reads
 * payloads, some or all head records beside them in `headRecords`. Two views are
 * built from them:
 *
 * - `fullHeadsOf` is every head as its record, for a step that reads any head's
 *   payload; it is an error unless every head record is held;
 * - `presenceHeadsOf` is every head as its record when the state holds it, and as
 *   its header's stand-in record otherwise, for a step that reads no payload: the
 *   stand-in's kind, id, node, node identifier, authority time, timestamps and
 *   reason are the record's own, and only its payload is `null`.
 *
 * What reads which: the dependency-closure plan, the closure and identifier
 * checks, freshness and self-proof readiness read presence, ids, identifiers and
 * certificates, never a payload, so they take the presence view. Reset compares
 * payloads, so it takes the full view.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').DeleteEvent} DeleteEvent */
/** @typedef {import('../journal/records').ValueEvent} ValueEvent */
/** @typedef {import('../journal/oracle/heads').HeadSelection} HeadSelection */
/** @typedef {import('./head_header').RetainedHead} RetainedHead */

const {
    HeadSelectionClass,
    isValueEvent,
    journalRecordIdToString,
    makeJournalProjectionError,
} = require("../journal");
const { isValueHeadHeader, standInRecordOf } = require("./head_header");

/**
 * The refusal of a step that needs head records from a state that holds none.
 * @returns {JournalError}
 */
function headersOnlyError() {
    return makeJournalProjectionError(
        "the retained replay state holds head headers only, so this step must load " +
            "the head records first", ""
    );
}

/**
 * Rebuild the oracle's head view of a state from the head records it holds.
 *
 * @param {ReadonlyMap<string, RetainedHead>} heads
 * @param {ReadonlyMap<string, ValueEvent | DeleteEvent> | undefined} headRecords
 * @returns {Map<string, HeadSelection> | JournalError}
 */
function fullHeadsOf(heads, headRecords) {
    if (headRecords === undefined) {
        return headersOnlyError();
    }
    /** @type {Map<string, HeadSelection>} */
    const full = new Map();
    for (const [nodeKeyString, head] of heads) {
        const record = headRecords.get(journalRecordIdToString(head.winner.id));
        if (record === undefined || isValueEvent(record) !== isValueHeadHeader(head.winner)) {
            return makeJournalProjectionError(
                "the head record of a retained head is not loaded", nodeKeyString
            );
        }
        full.set(nodeKeyString, new HeadSelectionClass(head.nodeKey, record));
    }
    return full;
}

/**
 * The head view of a state for a step that reads no payload: each head is its
 * record when the state holds it, and its header's stand-in otherwise.
 *
 * @param {ReadonlyMap<string, RetainedHead>} heads
 * @param {ReadonlyMap<string, ValueEvent | DeleteEvent>} headRecords
 * @returns {Map<string, HeadSelection>}
 */
function presenceHeadsOf(heads, headRecords) {
    /** @type {Map<string, HeadSelection>} */
    const view = new Map();
    for (const [nodeKeyString, head] of heads) {
        const record = headRecords.get(journalRecordIdToString(head.winner.id));
        view.set(nodeKeyString, new HeadSelectionClass(head.nodeKey, record ?? standInRecordOf(head.winner)));
    }
    return view;
}

module.exports = {
    fullHeadsOf,
    headersOnlyError,
    presenceHeadsOf,
};
