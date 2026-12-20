/**
 * Whether a held source snapshot is already incorporated by the receiver, decided from
 * constant-size committed metadata alone.
 *
 * `incremental-graph-journal-sync.md` §Host-count bounded settling schedule calls a
 * synchronization which imports no retained record and authors no normalization record
 * semantically redundant, and §Pairwise result law item 6 makes a repeated
 * synchronization against an incorporated source a no-op. A source whose committed
 * frontier is covered by the receiver's committed frontier, at the same database
 * version and graph scheme, is exactly such a source:
 *
 * - every coordinate the source retains is already retained by the receiver, because
 *   compatible supported states agree on every shared writer prefix (`theorems.md`
 *   Laws 8 and 8a), so there is no foreign suffix to import; and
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
 * The receiver's own committed metadata is not trusted on its own either. The ordinary
 * synchronization reconciles the receiver's committed writer state with the records it
 * actually retains, which is how a host notices that it lost part of its own history.
 * The predicate runs the same reconciliation, one positioned read per writer, and
 * answers `false` when it fails, so such a receiver still synchronizes and reports it.
 */

const { GRAPH_SCHEME_KEY } = require('../database');
const {
    compareJournalSequence,
    journalSequenceAtFrontier,
} = require('../journal');
const {
    deserializeWriterState,
    journalRetainsRecords,
    readCommittedWriterState,
    readJournalSource,
} = require('../journal_store');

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
 * The cost is constant in retained history and in graph size: it reads the receiver's
 * version, graph scheme and committed writer state, reconciles that state with the
 * last retained record of each writer, and compares two frontiers of one coordinate per
 * writer.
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
    if (await readJournalSource(receiverJournal, receiverCommitted) instanceof Error) {
        return false;
    }
    const sourceCommitted = deserializeWriterState(source.committedState, source.fingerprint);
    if (sourceCommitted instanceof Error) {
        return false;
    }
    return frontierCovers(receiverCommitted.committedFrontier, sourceCommitted.committedFrontier);
}

module.exports = {
    isSourceSnapshotIncorporated,
};
