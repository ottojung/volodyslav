/**
 * Loading the head records of a retained replay state for a step that reads
 * payloads.
 *
 * The retained state keeps head headers only (`head_header.js`). Synchronization
 * and reset project the whole graph and compare payloads, so after forking they
 * read each current head record back from the receiver's own retained journal, one
 * positioned read per node, and check it against its header: same id, same kind,
 * same node, and the SHA-256 of its canonical text equal to the header's hash. A
 * record which has changed since the header was taken is refused rather than
 * projected.
 *
 * A state which already holds its head records (one built by the maintenance
 * traversal, or started empty) reads nothing. The records live in the fork's
 * `headRecords` only: `commitRetainedReplayState` does not carry them into a state
 * which held headers only, so a state from a cold start or from the process-wide
 * registry never keeps a payload.
 */

/** @typedef {import('../journal/errors').AnyJournalError} JournalError */
/** @typedef {import('../journal/records').DeleteEvent} DeleteEvent */
/** @typedef {import('../journal/records').ValueEvent} ValueEvent */
/** @typedef {import('../journal/oracle/record_source').JournalSource} JournalSource */
/** @typedef {import('./head_header').HeadHeader} HeadHeader */
/** @typedef {import('./retained').RetainedReplayState} RetainedReplayState */

const {
    isDeleteEvent,
    isValueEvent,
    journalRecordIdToString,
    makeJournalSourceReadError,
    nodeKeyToCanonicalString,
    suffixReaderOf,
} = require("../journal");
const { headRecordHash, isValueHeadHeader } = require("./head_header");

/**
 * Read one head record at its own coordinate.
 *
 * @param {JournalSource} source
 * @param {HeadHeader} header
 * @returns {Promise<import('../journal/records').JournalRecord | undefined | JournalError>}
 */
async function readAt(source, header) {
    const reader = suffixReaderOf(source, header.id.author, header.id.sequence);
    try {
        const record = await reader.nextRecord();
        const failure = reader.failure();
        return failure === undefined ? record : failure;
    } finally {
        if (reader.close !== undefined) {
            await reader.close();
        }
    }
}

/**
 * The head record a header names, read from `source` and checked against it.
 *
 * @param {JournalSource} source
 * @param {string} nodeKeyString
 * @param {HeadHeader} header
 * @returns {Promise<ValueEvent | DeleteEvent | JournalError>}
 */
async function loadHeadRecord(source, nodeKeyString, header) {
    const idText = journalRecordIdToString(header.id);
    const record = await readAt(source, header);
    if (record instanceof Error) {
        return record;
    }
    if (record === undefined || journalRecordIdToString(record.id) !== idText) {
        return makeJournalSourceReadError("the retained summary names a missing head record " + idText);
    }
    if ((!isValueEvent(record) && !isDeleteEvent(record)) ||
        isValueEvent(record) !== isValueHeadHeader(header) ||
        nodeKeyToCanonicalString(record.node) !== nodeKeyString) {
        return makeJournalSourceReadError("a retained head header disagrees with its Journal record " + idText);
    }
    if (headRecordHash(record) !== header.recordHash) {
        return makeJournalSourceReadError(
            "the retained head record's content differs from the committed shard hash " + idText
        );
    }
    return record;
}

/**
 * Hold every current head record beside the state.
 *
 * @param {RetainedReplayState} state - A fork; its `headRecords` is replaced.
 * @param {JournalSource} source - The journal the state describes.
 * @returns {Promise<JournalError | undefined>}
 */
async function loadRetainedHeadRecords(state, source) {
    if (state.headRecords !== undefined) {
        return undefined;
    }
    /** @type {Map<string, ValueEvent | DeleteEvent>} */
    const records = new Map();
    for (const [nodeKeyString, head] of state.heads) {
        const record = await loadHeadRecord(source, nodeKeyString, head.winner);
        if (record instanceof Error) {
            return record;
        }
        records.set(journalRecordIdToString(record.id), record);
    }
    state.headRecords = records;
    return undefined;
}

module.exports = { loadRetainedHeadRecords };
