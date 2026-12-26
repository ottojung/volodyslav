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
 * A synchronization that publishes only the nodes it changed reads fewer: the
 * merge nodes' records before its cuts, and the changed nodes' records after them
 * (`journal_sync/synchronize.js`). A record a step already holds, because the
 * state was built with every record or the record was admitted by the step, is
 * not read again. The records live in the fork's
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
 * Hold current head records beside the state: every head's, or only those of the
 * nodes named. A head whose record the state already holds is not read again, so
 * a state that holds every record reads nothing.
 *
 * On a failure the state may hold some of the records read before it, each one
 * already checked against its header.
 *
 * @param {RetainedReplayState} state - A fork; its `headRecords` is extended.
 * @param {JournalSource} source - The journal the state describes.
 * @param {Iterable<string>} [nodeKeyStrings] - The nodes whose head records to hold;
 *   every node when omitted.
 * @returns {Promise<JournalError | undefined>}
 */
async function loadRetainedHeadRecords(state, source, nodeKeyStrings) {
    /** @type {Map<string, ValueEvent | DeleteEvent>} */
    const records = state.headRecords ?? new Map();
    for (const nodeKeyString of nodeKeyStrings ?? state.heads.keys()) {
        const head = state.heads.get(nodeKeyString);
        if (head === undefined || records.has(journalRecordIdToString(head.winner.id))) {
            continue;
        }
        const record = await loadHeadRecord(source, nodeKeyString, head.winner);
        if (record instanceof Error) {
            return record;
        }
        records.set(journalRecordIdToString(record.id), record);
    }
    state.headRecords = records;
    return undefined;
}

/**
 * The nodes whose current value is a merge rule's fold over its head record's
 * payload (`merge_fold.js` `currentMergeState`): a projection reads those payloads
 * to build the node's occurrence, so they are held before any cut. There are few.
 *
 * @param {RetainedReplayState} state
 * @returns {Array<string>}
 */
function mergeHeadNodesOf(state) {
    /** @type {Array<string>} */
    const nodes = [];
    for (const [nodeKeyString, head] of state.heads) {
        if (isValueHeadHeader(head.winner) && state.proofs.mergeOf(head.winner.node) !== undefined) {
            nodes.push(nodeKeyString);
        }
    }
    return nodes;
}

module.exports = { loadRetainedHeadRecords, mergeHeadNodesOf };
