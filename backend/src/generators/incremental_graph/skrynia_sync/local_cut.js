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
    journalKeyToString,
    journalTextToString,
    makeMissingDataError,
} = require('../database');
const {
    JOURNAL_STATE_KEY,
    currentJournalItemFetcher,
    looksLikeStub,
    rangesOfJournal,
    readCommittedWriterState,
    recordRowAt,
    resolvedRecordRows,
    sequenceOfRecordKey,
} = require('../journal_store');
const {
    isJournalError,
    journalAuthorToString,
    journalSequenceToString,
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
 * Record texts of one author in the active replica, in order.
 *
 * Each row's key is checked against the coordinate it should hold, and a stub's text
 * is never yielded as a record (`docs/specs/skrynia-local-storage-limit.md`, "Readers
 * of local Journal rows"). A dropped row is read from its range only when `fetching` is
 * set, by the running maintenance pass's fetcher; otherwise it is `MissingDataError`.
 * @param {RootDatabase} rootDatabase
 * @param {string} author
 * @param {boolean} [fetching] - Read dropped ranges from the cache folder (after a migration).
 * @returns {import('../../../skrynia').RecordTexts}
 */
function localRecordTexts(rootDatabase, author, fetching = false) {
    const journal = rootDatabase.replicaJournalSublevel(rootDatabase.currentReplicaName());
    const fetcher = fetching ? currentJournalItemFetcher() : undefined;
    return async function* texts(start, end) {
        let expected = start;
        for await (const [key, text] of resolvedRecordRows(journal, author, start, end, fetcher)) {
            if (sequenceOfRecordKey(journalKeyToString(key)) !== expected || looksLikeStub(text)) {
                throw new LocalCutError('local record ' + author + ':' + expected.toString() + ' is not held as a record');
            }
            yield text;
            expected += BigInt(1);
        }
    };
}

/**
 * The text of one local record, or `undefined` when the active replica lacks it. A
 * dropped record is `MissingDataError`, never `undefined`, because `undefined` means
 * that the record was rolled back.
 * @param {RootDatabase} rootDatabase
 * @param {string} author
 * @param {bigint} sequence
 * @returns {Promise<string | undefined>}
 */
async function localRecordText(rootDatabase, author, sequence) {
    const storage = rootDatabase.schemaStorageForReplica(rootDatabase.currentReplicaName());
    const row = await recordRowAt(rangesOfJournal(storage.journal), author, sequence);
    if (row.status === 'record') {
        // A text that starts as a stub but is none is damaged, not rolled back.
        if (looksLikeStub(row.text)) {
            throw new LocalCutError('local record ' + author + ':' + sequence.toString() + ' is a damaged stub');
        }
        return row.text;
    }
    if (row.status === 'absent') return undefined;
    if (row.range === undefined) {
        throw new LocalCutError('local record ' + author + ':' + sequence.toString() + ' is a stub with no range');
    }
    throw makeMissingDataError('journal ' + row.range.key, row.range.stub.sha256, 'journal');
}

module.exports = {
    isLocalCutError,
    localRecordText,
    localRecordTexts,
    readCommittedCut,
};
