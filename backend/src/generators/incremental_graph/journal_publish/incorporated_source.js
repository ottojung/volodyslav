/**
 * Whether a held source snapshot is already incorporated by the receiver, decided from
 * committed metadata and the last records of each writer.
 *
 * `incremental-graph-journal-sync.md` §Pairwise result law item 6 makes a repeated
 * synchronization against an incorporated source a semantic no-op. A source whose committed
 * frontier is covered by the receiver's committed frontier, at the same database
 * version and graph scheme, is exactly such a source:
 *
 * - every coordinate the source retains is already retained by the receiver, because
 *   both hold the same last records of every writer the source names
 *   (`journal/stream_ends.js`), so there is no foreign suffix to import; and
 * - the receiver's committed projection is already normalized for everything it
 *   retains, so nothing new can require receiver-authored normalization.
 *
 * The predicate therefore lets a transport skip transferring and scanning such a
 * snapshot entirely. It is deliberately conservative: any missing, malformed or
 * incompatible piece of metadata answers `false`, and the caller performs the ordinary
 * synchronization, which reports the real error. A source which is ahead of the
 * receiver's own writer is not covered, so `JournalWriterBehindError` is still raised
 * by the ordinary path.
 *
 * Neither side's committed metadata is trusted on its own. The ordinary synchronization
 * reconciles each side's committed writer state with the records that side actually
 * holds, and refuses a receiver whose persisted retained replay summary is missing,
 * unreadable or describes other retained lengths; that is how a damaged host is
 * reported. The predicate answers `true` only when the Journal-metadata part of those
 * checks passes at a few reads per writer:
 *
 * - the receiver's committed state reconciles with its retained records;
 * - its summary metadata parses, names the receiver's own writer, and admits exactly
 *   the length the receiver retains of every writer;
 * - the source's committed frontier names at least one record, the source snapshot holds
 *   the same last records as the receiver of every writer that frontier names, and it holds no record of its
 *   own writer at the sequence after its committed head.
 *
 * It does not read the rest of either side. A covered host whose tree is damaged
 * elsewhere, for example a malformed rendered file, a corrupt node shard, or own-writer
 * records further past its head with none at the next sequence (which the ordinary
 * path finds by reading the writer's greatest retained key), is
 * therefore reported only once the host advances and the ordinary synchronization reads
 * it, or, on the receiver, at the next publication that loads the shards.
 */

const { GRAPH_SCHEME_KEY } = require('../database');
const {
    compareJournalSequence,
    journalAuthorToString,
    journalSequenceAtFrontier,
    journalSequenceToString,
    streamEndsAgree,
    successorJournalSequence,
    tryDecodeJournalRecord,
    ZERO_JOURNAL_SEQUENCE,
} = require('../journal');
const { isJournalText, journalKeyToString, journalTextToString } = require('../database');
const {
    JOURNAL_RETAINED_STATE_KEY,
    deserializeWriterState,
    journalRetainsRecords,
    makeJournalRecordKey,
    currentJournalItemFetcher,
    rangesOfJournal,
    readCommittedWriterState,
    readJournalSource,
    recordRowAt,
    resolvedRecordText,
} = require('../journal_store');
const { createHash } = require('node:crypto');

/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {Parameters<typeof readJournalSource>[0]} ReplicaJournalSublevel */
/** @typedef {import('../journal/types').JournalFrontier} JournalFrontier */

/**
 * The committed metadata of one held source snapshot, read by the transport without
 * transferring the snapshot's records or projection.
 *
 * @typedef {object} HeldSourceSummary
 * @property {unknown} fingerprint - The snapshot's persisted `global/fingerprint`.
 * @property {unknown} version - The snapshot's persisted `global/version`.
 * @property {unknown} graphScheme - The snapshot's persisted `global/graph_scheme`.
 * @property {unknown} committedState - The snapshot's committed writer state, decoded
 *   from its persisted journal `state` text.
 * @property {(key: string) => Promise<string | undefined>} readJournalText - The text the
 *   snapshot holds under this journal key, or `undefined` when it holds none or it cannot
 *   be read.
 * @property {(key: string) => Promise<boolean>} lacksJournalKey - Whether the snapshot
 *   definitely holds nothing under this journal key; `false` when that cannot be told.
 */

/**
 * @typedef {object} IncorporatedSourceRequest
 * @property {SchemaStorage} receiverStorage - The receiver's active replica storage.
 * @property {ReplicaJournalSublevel} receiverJournal - The same replica's raw journal
 *   sublevel, which the reconciliation with retained records reads.
 * @property {string} receiverFingerprint - The receiver's own database fingerprint.
 * @property {HeldSourceSummary} source
 */

/**
 * The properties that this type carries are:
 * - calling it answers `true` only for a source whose synchronization by the ordinary
 *   path would import nothing and author nothing, and only when the Journal-metadata
 *   reconciliations the ordinary path runs on both sides pass (this module's header
 *   lists them and what is not read);
 * - it changes nothing, so answering `false` is always safe: the caller then runs the
 *   ordinary synchronization.
 *
 * The proof of those properties is guaranteed by:
 * - This typedef cannot enforce the properties by construction.
 * - Therefore the function which returns it is part of the proof, and there is exactly
 *   one such function:
 *   - `isSourceSnapshotIncorporated`: it only reads, and it answers `true` only after the
 *     compatibility, reconciliation, summary, record-presence and coverage checks this
 *     module's header describes.
 *
 * @typedef {(request: IncorporatedSourceRequest) => Promise<boolean>} SourceIncorporatedCheck
 */

/**
 * Whether every coordinate `covered` names is at or below `covering`.
 *
 * @param {JournalFrontier} covering
 * @param {JournalFrontier} covered
 * @returns {boolean}
 */
function frontierCovers(covering, covered) {
    for (const [author, sequence] of covered) {
        if (compareJournalSequence(sequence, journalSequenceAtFrontier(covering, author)) > 0) {
            return false;
        }
    }
    return true;
}

/**
 * Whether the held source is already incorporated by the receiver.
 *
 * It makes a number of reads constant in retained history and in graph size and linear
 * in the number of writers: it reads the receiver's version, graph scheme, committed writer state and
 * summary key, reconciles that state with the last retained record of each writer,
 * compares two frontiers of one coordinate per writer, and asks the source for the last
 * records of each of its writers (`journal/stream_ends.js`). On the Git transport each of those path lookups costs
 * Git time that grows with the size of the rendered journal directory (performance doc,
 * Known gaps).
 *
 * @param {IncorporatedSourceRequest} request
 * @returns {Promise<boolean>}
 */
async function isSourceSnapshotIncorporated(request) {
    const { receiverStorage, receiverJournal, receiverFingerprint, source } = request;
    if (typeof source.fingerprint !== 'string' ||
        typeof source.version !== 'string' ||
        typeof source.graphScheme !== 'string') {
        return false;
    }
    if (await receiverStorage.global.get('version') !== source.version) {
        return false;
    }
    if (await receiverStorage.global.get(GRAPH_SCHEME_KEY) !== source.graphScheme) {
        return false;
    }
    if (!await journalRetainsRecords(receiverStorage.journal)) {
        return false;
    }
    const receiverCommitted = await readCommittedWriterState(
        receiverStorage.journal,
        receiverFingerprint,
        true
    );
    if (receiverCommitted instanceof Error) {
        return false;
    }
    const receiverSource = await readJournalSource(receiverJournal, receiverCommitted);
    if (receiverSource instanceof Error) {
        return false;
    }
    if (!summaryDescribes(
        await receiverStorage.journal.get(JOURNAL_RETAINED_STATE_KEY),
        receiverSource,
        receiverFingerprint
    )) {
        return false;
    }
    const sourceCommitted = deserializeWriterState(source.committedState, source.fingerprint);
    if (sourceCommitted instanceof Error) {
        return false;
    }
    if (!frontierCovers(receiverCommitted.committedFrontier, sourceCommitted.committedFrontier)) {
        return false;
    }
    if (!namesRecords(sourceCommitted.committedFrontier) ||
        !await holdsSameRecords(receiverStorage, source, sourceCommitted.committedFrontier)) {
        return false;
    }
    const next = successorJournalSequence(sourceCommitted.writerHead);
    if (next instanceof Error) {
        return false;
    }
    const beyond = makeJournalRecordKey(sourceCommitted.localWriter, next);
    return !(beyond instanceof Error) && await source.lacksJournalKey(journalKeyToString(beyond));
}

/**
 * Whether the replica holds `text` as the record at one coordinate. A dropped record is
 * compared by the hash its header stub keeps, or read from its range by the running
 * maintenance pass (`journal_store/dropped_rows.js`).
 *
 * @param {SchemaStorage} storage
 * @param {import('../journal/types').JournalAuthor} author
 * @param {import('../journal/types').JournalSequence} sequence
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function holdsText(storage, author, sequence, text) {
    const ranges = rangesOfJournal(storage.journal);
    const name = journalAuthorToString(author);
    const coordinate = BigInt(journalSequenceToString(sequence));
    const row = await recordRowAt(ranges, name, coordinate);
    if (row.status === 'record') return row.text === text;
    if (row.status === 'stub') return row.stub.sha256 === createHash('sha256').update(text, 'utf8').digest('hex');
    if (row.status === 'absent') return false;
    return await resolvedRecordText(ranges, name, coordinate, currentJournalItemFetcher()) === text;
}

/**
 * Whether the replica holds the same last records as the snapshot of every writer the
 * snapshot's committed frontier names.
 *
 * Compared by content: two copies of one database which both kept writing hold different
 * records under one key.
 *
 * @param {SchemaStorage} storage
 * @param {HeldSourceSummary} source
 * @param {JournalFrontier} frontier
 * @returns {Promise<boolean>}
 */
async function holdsSameRecords(storage, source, frontier) {
    for (const [author, last] of frontier) {
        if (compareJournalSequence(last, ZERO_JOURNAL_SEQUENCE) <= 0) continue;
        const agree = await streamEndsAgree(last, async (sequence) => {
            const key = makeJournalRecordKey(author, sequence);
            if (key instanceof Error) {
                return { same: false };
            }
            const theirs = await source.readJournalText(journalKeyToString(key));
            if (theirs === undefined || !await holdsText(storage, author, sequence, theirs)) {
                return { same: false };
            }
            const record = tryDecodeJournalRecord(theirs);
            return record instanceof Error ? { same: true } : { same: true, record };
        });
        if (!agree) {
            return false;
        }
    }
    return true;
}

/**
 * Whether a database is an older or diverged copy of the one a checkpoint of the same
 * writer holds: the checkpoint holds last records of a writer which the database lacks or
 * holds with another content.
 *
 * Only a checkpoint of the database's own writer with a readable writer state can answer
 * `true`; every other checkpoint says nothing about the database's age.
 *
 * @param {SchemaStorage} storage - The database's active replica.
 * @param {string} fingerprint - The database's own fingerprint.
 * @param {HeldSourceSummary} checkpoint
 * @returns {Promise<boolean>}
 */
async function isBehindCheckpoint(storage, fingerprint, checkpoint) {
    if (checkpoint.fingerprint !== fingerprint) {
        return false;
    }
    const committed = deserializeWriterState(checkpoint.committedState, fingerprint);
    if (committed instanceof Error) {
        return false;
    }
    return !await holdsSameRecords(storage, checkpoint, committed.committedFrontier);
}

/**
 * Whether the receiver's persisted summary metadata names its own writer and admits
 * exactly the length it retains of every writer: the length part of
 * `refuseStaleRetainedState`, read from the metadata alone, without the node shards.
 *
 * @param {unknown} raw - The persisted `retained_state` value.
 * @param {{writers: () => Iterable<import('../journal/types').JournalAuthor>, retainedLengthOf: (author: import('../journal/types').JournalAuthor) => import('../journal/types').JournalSequence | undefined}} receiver
 * @param {string} receiverFingerprint
 * @returns {boolean}
 */
function summaryDescribes(raw, receiver, receiverFingerprint) {
    if (!isJournalText(raw)) {
        return false;
    }
    /** @type {unknown} */
    let metadata;
    try {
        metadata = JSON.parse(journalTextToString(raw));
    } catch {
        return false;
    }
    if (typeof metadata !== 'object' || metadata === null ||
        !('localWriter' in metadata) || metadata.localWriter !== receiverFingerprint ||
        !('admittedLengths' in metadata) || !Array.isArray(metadata.admittedLengths)) {
        return false;
    }
    /** @type {Map<string, string>} */
    const admitted = new Map();
    for (const entry of metadata.admittedLengths) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
            return false;
        }
        admitted.set(entry[0], entry[1]);
    }
    let writers = 0;
    for (const author of receiver.writers()) {
        writers += 1;
        const retained = receiver.retainedLengthOf(author);
        const length = admitted.get(journalAuthorToString(author));
        if (retained === undefined || length !== journalSequenceToString(retained)) {
            return false;
        }
    }
    return writers === admitted.size;
}

/**
 * Whether a committed frontier names at least one record.
 *
 * @param {JournalFrontier} frontier
 * @returns {boolean}
 */
function namesRecords(frontier) {
    for (const [, sequence] of frontier) {
        if (compareJournalSequence(sequence, ZERO_JOURNAL_SEQUENCE) > 0) return true;
    }
    return false;
}

module.exports = {
    isBehindCheckpoint,
    isSourceSnapshotIncorporated,
};
