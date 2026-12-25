/**
 * The committed cut of the local database that one publish describes.
 *
 * `docs/specs/skrynia-journal-sync.md` §Publish step 1: a publish reads the committed
 * writer state, version, graph scheme, fingerprint and allocator watermark of the
 * active replica in one read, and for every author the committed frontier entry.
 * Nothing else is published: the graph projection is not, because every peer path
 * reads only records and the committed writer state.
 */

const {
    GRAPH_SCHEME_KEY,
    LAST_NODE_INDEX_KEY,
    isJournalText,
    journalTextToString,
} = require('../database');
const {
    JOURNAL_STATE_KEY,
    makeJournalRecordKey,
    readCommittedWriterState,
} = require('../journal_store');
const {
    isJournalError,
    journalAuthorToString,
    journalSequenceToString,
    makeJournalAuthor,
    makeJournalSequence,
} = require('../journal');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */

/**
 * @typedef {object} CommittedCut
 * @property {string} fingerprint
 * @property {string} databaseVersion
 * @property {string} graphScheme
 * @property {string} writerStateText - The committed writer state exactly as stored.
 * @property {CommittedWriterState} writerState
 * @property {number} lastNodeIndex
 * @property {Map<string, bigint>} frontier - Every author with at least one committed record.
 */

class LocalCutError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'LocalCutError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is LocalCutError}
 */
function isLocalCutError(object) {
    return object instanceof LocalCutError;
}

/**
 * @param {RootDatabase} rootDatabase
 * @returns {Promise<CommittedCut>}
 */
async function readCommittedCut(rootDatabase) {
    const storage = rootDatabase.schemaStorageForReplica(rootDatabase.currentReplicaName());
    const fingerprint = rootDatabase.getFingerprint();
    const [version, graphScheme, lastNodeIndex, stateText] = await Promise.all([
        storage.global.get('version'),
        storage.global.get(GRAPH_SCHEME_KEY),
        storage.global.get(LAST_NODE_INDEX_KEY),
        storage.journal.get(JOURNAL_STATE_KEY),
    ]);
    if (typeof version !== 'string' || typeof graphScheme !== 'string' || typeof lastNodeIndex !== 'number') {
        throw new LocalCutError('the local database has no complete version, graph scheme and allocator watermark');
    }
    if (!isJournalText(stateText)) {
        throw new LocalCutError('the local database has no committed Journal writer state yet');
    }
    const writerState = await readCommittedWriterState(storage.journal, fingerprint, true);
    if (isJournalError(writerState)) {
        throw writerState;
    }
    /** @type {Map<string, bigint>} */
    const frontier = new Map();
    for (const [author, sequence] of writerState.committedFrontier) {
        const value = BigInt(journalSequenceToString(sequence));
        if (value > BigInt(0)) frontier.set(journalAuthorToString(author), value);
    }
    return {
        fingerprint,
        databaseVersion: version,
        graphScheme,
        writerStateText: journalTextToString(stateText),
        writerState,
        lastNodeIndex,
        frontier,
    };
}

/**
 * @param {string} author
 * @param {bigint} sequence
 * @returns {import('../database/types').JournalKey}
 */
function recordKey(author, sequence) {
    const a = makeJournalAuthor(author);
    if (isJournalError(a)) throw a;
    const s = makeJournalSequence(sequence.toString());
    if (isJournalError(s)) throw s;
    const key = makeJournalRecordKey(a, s);
    if (isJournalError(key)) throw key;
    return key;
}

/**
 * Record texts of one author in the active replica, in order.
 * @param {RootDatabase} rootDatabase
 * @param {string} author
 * @returns {import('../../../skrynia').RecordTexts}
 */
function localRecordTexts(rootDatabase, author) {
    const journal = rootDatabase.replicaJournalSublevel(rootDatabase.currentReplicaName());
    return async function* texts(start, end) {
        let expected = start;
        for await (const [, value] of journal.iterator({ gte: recordKey(author, start), lte: recordKey(author, end) })) {
            if (!isJournalText(value)) {
                throw new LocalCutError('local record ' + author + ':' + expected.toString() + ' is not text');
            }
            yield journalTextToString(value);
            expected += BigInt(1);
        }
    };
}

/**
 * The text of one local record, or `undefined` when the active replica lacks it.
 * @param {RootDatabase} rootDatabase
 * @param {string} author
 * @param {bigint} sequence
 * @returns {Promise<string | undefined>}
 */
async function localRecordText(rootDatabase, author, sequence) {
    const storage = rootDatabase.schemaStorageForReplica(rootDatabase.currentReplicaName());
    const value = await storage.journal.get(recordKey(author, sequence));
    return isJournalText(value) ? journalTextToString(value) : undefined;
}

module.exports = {
    isLocalCutError,
    localRecordText,
    localRecordTexts,
    readCommittedCut,
};
