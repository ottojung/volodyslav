/**
 * Synchronizing a Journal 3 receiver from the snapshot a filesystem checkpoint carries.
 *
 * `incremental-graph-journal-sync.md` §Purpose states the operation this module performs:
 * the receiver retains its own history, imports every missing foreign-writer suffix from the
 * held snapshot, authors only the normalization the union still owes, and exposes the result
 * in one write. This module is that operation for a receiver reached through the
 * synchronization lifecycle. It reads the receiver's retained journal and the held snapshot
 * as the two sources `synchronizeRetainedJournal` targets, and hands the outcome to the one
 * publication write which exposes it.
 *
 * The operation it exports is handed to the synchronization lifecycle by the caller which owns
 * a synchronization, because the `database` barrel and the Journal barrel require each other
 * and the module graph which reaches both from inside the database barrel would read a
 * half-built module in whichever direction the process happened to load first.
 */

const {
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
    requireValidFingerprint,
} = require('../database');
const { greatestObservedHighWater } = require('./observed_high_water');
const { installSyncOutcome } = require('./sync_publication');
const { publishSyncStaged } = require('./sync_staged');
const {
    HELD_IMPORT_BOUND,
    heldSnapshotHoldsItsCommittedState,
    pendingForeignRecords,
    heldSnapshotRetainsRecords,
    readHeldSyncSnapshot,
} = require('./held_sync_source');
const {
    isJournalError,
    makeJournalAuthor,
    makeJournalProjectionError,
} = require('../journal');
const { isFreshEmptySource } = require('./empty_source');
const {
    SnapshotIdentityClass,
    synchronizeRetainedJournal,
} = require('../journal_sync');
const { makeCurrentInputKeysOfNode } = require('../journal_bootstrap_startup');
const {
    journalRetainsRecords,
    keepRetainedState,
    readCommittedWriterState,
    readJournalSource,
    readRetainedReplayState,
    retainedStateScope,
    serializeWriterState,
    persistedShardIntegrity,
    takeRetainedState,
} = require('../journal_store');

/** @typedef {import('../database/synchronize').Capabilities} Capabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */

/**
 * Thrown when a receiver which retains Journal records is asked to synchronize from a
 * filesystem snapshot which retains none.
 *
 * `incremental-graph-journal-sync.md` §Purpose requires the held snapshot to be one stable
 * compatible `JournalSnapshot`. A pre-Journal checkpoint materializes rows and retains no
 * record, so there is no source journal for synchronization to import from, and adopting the
 * rows would be the pre-Journal canonical-bootstrap join which synchronization is not.
 * Restoring such an installation is the absent-state restoration lifecycle of
 * `database-lifecycle.md`, not a synchronization.
 */
class SyncSourceIsNotAJournalSnapshotError extends Error {
    /**
     * @param {string} fingerprint
     */
    constructor(fingerprint) {
        super(
            `Cannot synchronize Journal receiver from snapshot ${fingerprint}: the snapshot ` +
                'retains no Journal records, so it is a pre-Journal checkpoint and not a ' +
                'Journal 3 source snapshot'
        );
        this.name = 'SyncSourceIsNotAJournalSnapshotError';
        this.fingerprint = fingerprint;
    }
}

/**
 * @param {unknown} object
 * @returns {object is SyncSourceIsNotAJournalSnapshotError}
 */
function isSyncSourceIsNotAJournalSnapshotError(object) {
    return object instanceof SyncSourceIsNotAJournalSnapshotError;
}

/**
 * @param {unknown} value
 * @param {string} what
 * @returns {string}
 */
function requireText(value, what) {
    if (typeof value !== 'string') {
        throw new Error(`synchronization requires the receiver's persisted ${what}, which is not a string`);
    }
    return value;
}

/**
 * The current graph schema's direct inputs per node, as replay requires them.
 *
 * `makeCurrentInputKeysOfNode` reports a node the scheme does not name as having no
 * template at all. A node the current schema does not name has no direct inputs in the
 * current schema either, so its input set is empty and the schema's proof rule for it
 * has nothing to require. Synchronization reads this function as the whole current input
 * derivation, so the rule is applied here once rather than at each reader.
 *
 * @param {import('../database/graph_scheme').GraphScheme} graphScheme
 * @returns {(nodeKeyString: string) => ReadonlyArray<string>}
 */
function currentInputKeysOfGraphScheme(graphScheme) {
    const template = makeCurrentInputKeysOfNode(graphScheme);
    return (nodeKeyString) => template(nodeKeyString) ?? [];
}

/**
 * @typedef {object} JournalSyncRequest
 * @property {RootDatabase} database
 * @property {Capabilities} capabilities
 * @property {ReplicaName} receiver - The activated replica, which retains `JR`.
 * @property {ReplicaName} source - The replica the held snapshot was scanned into, and
 *   which the synchronization is published into.
 * @property {import('../journal').MergeOf} mergeOf - The running release's merge rule
 *   per node.
 */

/**
 * The properties that this type carries are:
 * - calling it synchronizes a receiver which retains Journal records and returns whether
 *   the receiver's exposed replica changed;
 * - a synchronization which imports and authors nothing publishes nothing and answers
 *   `false`; any other publishes the whole synchronization into the inactive replica in
 *   one batch and moves the replica pointer only after that batch has succeeded, so the
 *   receiver is never observed holding a journal which disagrees with its own graph.
 *
 * The proof of those properties is guaranteed by:
 * - This typedef cannot enforce the properties by construction.
 * - Therefore the function which returns it is part of the proof, and there is exactly
 *   one such function:
 *   - `syncJournalReceiverToSource`: it returns `false` before any write when the outcome
 *     is not state-advancing; otherwise it installs the outcome through
 *     `installSyncOutcome`, which batches every operation of the publication and moves
 *     the replica pointer after the batch, and it reports the receiver as changed only
 *     when the synchronization completed.
 *
 * The synchronization which calls it supplies every member of the request but the
 * merge rules, which the running release binds.
 *
 * @typedef {(request: Omit<JournalSyncRequest, "mergeOf">) => Promise<boolean>} SyncReceiverToSource
 */

/**
 * Synchronize a Journal 3 receiver from the held snapshot a filesystem checkpoint carries.
 *
 * The snapshot is read as the one held `JournalSnapshot` synchronization targets: its
 * retained journal, its version and its graph scheme all come from the same namespace, so the
 * source cannot be paired with the metadata of another cut. The receiver contributes its own
 * retained journal, its own writer identity and its own committed writer state, and the
 * result is published into the snapshot's inactive namespace in one write, after which that
 * namespace becomes the receiver.
 *
 * @param {JournalSyncRequest} request
 * @returns {Promise<boolean>} Whether the active replica pointer changed: false exactly
 *   when the synchronization was not state-advancing and nothing was published.
 */
async function syncJournalReceiverToSource(request) {
    const { database, capabilities, receiver: receiverReplica, source: sourceReplica, mergeOf } = request;
    const receiverStorage = database.schemaStorageForReplica(receiverReplica);
    const sourceStorage = database.schemaStorageForReplica(sourceReplica);

    const sourceFingerprint = requireValidFingerprint(
        await sourceStorage.global.get('fingerprint'),
        'held synchronization source snapshot fingerprint'
    );
    if (!await journalRetainsRecords(sourceStorage.journal)) {
        // A fresh installation that has authored nothing is a no-op source; a damaged
        // Journal snapshot is reported (`empty_source.js`).
        if (await isFreshEmptySource(sourceStorage, sourceFingerprint)) {
            return false;
        }
        throw new SyncSourceIsNotAJournalSnapshotError(sourceFingerprint);
    }

    const receiverFingerprint = database.getFingerprint();
    const receiverVersion = requireText(await receiverStorage.global.get('version'), 'version');
    const receiverGraphScheme = requireText(
        await receiverStorage.global.get(GRAPH_SCHEME_KEY),
        'graph scheme'
    );
    const currentInputKeysOfNode = currentInputKeysOfGraphScheme(
        parseGraphScheme(receiverGraphScheme)
    );

    const sourceVersion = requireText(await sourceStorage.global.get('version'), 'source version');
    const sourceGraphScheme = requireText(
        await sourceStorage.global.get(GRAPH_SCHEME_KEY),
        'source graph scheme'
    );
    const sourceCommitted = await readCommittedWriterState(sourceStorage.journal, sourceFingerprint, true);
    if (isJournalError(sourceCommitted)) {
        throw sourceCommitted;
    }

    const committed = await readCommittedWriterState(receiverStorage.journal, receiverFingerprint, true);
    if (isJournalError(committed)) {
        throw committed;
    }
    const localWriter = makeJournalAuthor(receiverFingerprint);
    if (isJournalError(localWriter)) {
        throw localWriter;
    }

    const receiver = await readJournalSource(
        database.replicaJournalSublevel(receiverReplica),
        committed
    );
    if (receiver instanceof Error) {
        throw receiver;
    }
    // `incremental-graph-journal-storage.md` §Change-bounded proof summary requires the
    // receiver's active summary to be maintained incrementally and forbids a
    // synchronization from falling back to scanning unrelated retained history to
    // obtain it, so the summary is read from the same sublevel the receiver retains its
    // records in. A receiver which retains records but has no summary is the
    // missing-summary case that section reserves for explicit rebuild/maintenance, and
    // it fails closed here rather than being reconstructed by traversal.
    const retained = await readRetainedReplayState(receiverStorage.journal, {
        localWriter,
        currentInputKeysOfNode,
        mergeOf,
    });
    if (retained === undefined) {
        throw makeJournalProjectionError(
            'the receiver retains a Journal but has no persisted change-bounded proof summary, ' +
                'which requires explicit rebuild/maintenance (`volodyslav rebuild-database`) rather than a synchronization',
            ''
        );
    }
    if (retained instanceof Error) {
        throw retained;
    }

    const source = await readJournalSource(
        database.replicaJournalSublevel(sourceReplica),
        sourceCommitted
    );
    if (source instanceof Error) {
        throw source;
    }

    const result = await synchronizeRetainedJournal({
        receiver,
        retainedState: retained,
        source,
        localWriter,
        committed,
        observedHighWater: greatestObservedHighWater(
            committed.authorityHighWater,
            sourceCommitted.authorityHighWater
        ),
        publicationInstant: capabilities.datetime.now().toMillis(),
        currentInputKeysOfNode,
        receiverIdentity: new SnapshotIdentityClass(receiverVersion, receiverGraphScheme),
        sourceIdentity: new SnapshotIdentityClass(sourceVersion, sourceGraphScheme),
    });
    if ('error' in result) {
        throw result.error;
    }

    // A synchronization which imported nothing new and authored no normalization
    // record leaves Jfinal equal to the receiver's own committed journal, whose
    // projection is already the active replica. Such a synchronization is the semantic
    // no-op of `incremental-graph-journal-sync.md` §Pairwise result law item 6, so the
    // receiver keeps its active replica and publishes nothing.
    if (!result.outcome.stateAdvancing) {
        return false;
    }

    await installSyncOutcome({
        rootDatabase: database,
        targetReplica: sourceReplica,
        publication: {
            target: sourceStorage,
            retainedSource: receiver,
            retainedJournal: database.replicaJournalSublevel(receiverReplica),
            receiverVersion,
            receiverGraphScheme,
            receiverFingerprint,
            outcome: result.outcome,
        },
    });
    return true;
}

/**
 * @typedef {object} HeldJournalSyncRequest
 * @property {RootDatabase} database
 * @property {Capabilities} capabilities
 * @property {import('./held_sync_source').HeldKeyReader} held - The host's rendered
 *   snapshot, read key by key.
 * @property {number} [importBound] - The most foreign records this synchronization reads
 *   from the commit; `HELD_IMPORT_BOUND` when omitted.
 * @property {import('../journal').MergeOf} mergeOf - The running release's merge rule
 *   per node.
 */

/**
 * @typedef {object} HeldJournalSyncResult
 * @property {boolean} changed - Whether the receiver's active replica changed.
 * @property {import('./sync_staged').StagedPublicationStats | undefined} stats
 */

/**
 * Synchronize a Journal 3 receiver from a host snapshot held in Git, staging only the
 * change.
 *
 * This is `syncJournalReceiverToSource` without the transport's whole-snapshot copy and
 * without the whole-replica rebuild. The source is read straight from the host's Git
 * commit: its metadata and committed writer state first, then only the records of the
 * foreign suffixes the receiver is missing, as synchronization pulls them. The outcome
 * is staged into the receiver's inactive replica by `publishSyncStaged`, which first
 * brings that replica up to the active one by the Journal records between them and then
 * writes the imported records and only the rows of the nodes the synchronization may have
 * changed, after which the replica pointer moves to it.
 *
 * The answer is `undefined`, with nothing written, when the import is larger than
 * `importBound` records, which the two committed frontiers decide before any record is
 * read (`HELD_IMPORT_BOUND` says why the commit is not read for it), when the snapshot's
 * committed writer state is missing or malformed, or when the snapshot does not hold what
 * that state names (`heldSnapshotHoldsItsCommittedState`): the caller then synchronizes
 * through the ordinary path, which reads the host's tree once and reports any damage.
 *
 * @param {HeldJournalSyncRequest} request
 * @returns {Promise<HeldJournalSyncResult | undefined>}
 */
async function syncJournalReceiverFromHeld(request) {
    const { database, capabilities, held, mergeOf } = request;
    const receiverReplica = database.currentReplicaName();
    const receiverStorage = database.schemaStorageForReplica(receiverReplica);

    const snapshot = await readHeldSyncSnapshot(held);
    requireValidFingerprint(
        snapshot.fingerprint,
        'held synchronization source snapshot fingerprint'
    );
    if (snapshot.committed instanceof Error) {
        // A missing or malformed committed writer state is the ordinary path's to read
        // and report: it tells a pre-Journal checkpoint apart from a damaged Journal one.
        return undefined;
    }
    if (!heldSnapshotRetainsRecords(snapshot.committed)) {
        // A Journal snapshot whose committed writer state names no record is a peer
        // that has authored nothing yet: its Journal is empty, so there is nothing to
        // import and the receiver stays as it is. Like every held synchronization this
        // trusts the snapshot's records, never its rows, so the snapshot's rows are not
        // read. Only a state that also claims an own record past its empty head is left
        // to the ordinary path to report.
        return await heldSnapshotHoldsItsCommittedState(held, snapshot.committed)
            ? { changed: false, stats: undefined }
            : undefined;
    }
    const sourceCommitted = snapshot.committed;

    const receiverFingerprint = database.getFingerprint();
    const receiverVersion = requireText(await receiverStorage.global.get('version'), 'version');
    const receiverGraphScheme = requireText(
        await receiverStorage.global.get(GRAPH_SCHEME_KEY),
        'graph scheme'
    );
    const currentInputKeysOfNode = currentInputKeysOfGraphScheme(
        parseGraphScheme(receiverGraphScheme)
    );
    const sourceVersion = requireText(snapshot.version, 'source version');
    const sourceGraphScheme = requireText(snapshot.graphScheme, 'source graph scheme');

    const committed = await readCommittedWriterState(receiverStorage.journal, receiverFingerprint, true);
    if (isJournalError(committed)) {
        throw committed;
    }
    const localWriter = makeJournalAuthor(receiverFingerprint);
    if (isJournalError(localWriter)) {
        throw localWriter;
    }
    const pending = pendingForeignRecords(
        localWriter,
        committed.committedFrontier,
        sourceCommitted.committedFrontier
    );
    if (pending > BigInt(request.importBound ?? HELD_IMPORT_BOUND)) {
        return undefined;
    }
    if (!await heldSnapshotHoldsItsCommittedState(held, sourceCommitted)) {
        // The ordinary path reconciles a scanned source the same way and reports why.
        return undefined;
    }
    const receiver = await readJournalSource(
        database.replicaJournalSublevel(receiverReplica),
        committed
    );
    if (receiver instanceof Error) {
        throw receiver;
    }
    // The open database keeps the retained state in memory between publications, so a
    // synchronization which follows another publication through it reads none of it from
    // its shards (`journal_store/retained_registry.js`). Taking the copy removes it; it
    // is put back only once this synchronization has published, under the cut it
    // published.
    const committedText = JSON.stringify(serializeWriterState(committed));
    const retainedScope = retainedStateScope(receiverVersion, receiverGraphScheme);
    const inMemory = takeRetainedState(
        receiverFingerprint,
        receiverReplica,
        retainedScope,
        committedText,
        await persistedShardIntegrity(receiverStorage.journal)
    );
    if (inMemory !== undefined) {
        inMemory.currentInputKeysOfNode = currentInputKeysOfNode;
        inMemory.proofs.mergeOf = mergeOf;
    }
    const retained = inMemory ?? await readRetainedReplayState(receiverStorage.journal, {
        localWriter,
        currentInputKeysOfNode,
        mergeOf,
    });
    if (retained === undefined) {
        throw makeJournalProjectionError(
            'the receiver retains a Journal but has no persisted change-bounded proof summary, ' +
                'which requires explicit rebuild/maintenance (`volodyslav rebuild-database`) rather than a synchronization',
            ''
        );
    }
    if (retained instanceof Error) {
        throw retained;
    }

    // The staged publication writes the changed nodes' rows only, so the
    // synchronization reads only the head records whose payloads those rows need.
    const result = await synchronizeRetainedJournal({
        receiver,
        retainedState: retained,
        payloads: 'changed',
        source: snapshot.source,
        localWriter,
        committed,
        observedHighWater: greatestObservedHighWater(
            committed.authorityHighWater,
            sourceCommitted.authorityHighWater
        ),
        publicationInstant: capabilities.datetime.now().toMillis(),
        currentInputKeysOfNode,
        receiverIdentity: new SnapshotIdentityClass(receiverVersion, receiverGraphScheme),
        sourceIdentity: new SnapshotIdentityClass(sourceVersion, sourceGraphScheme),
    });
    if ('error' in result) {
        throw result.error;
    }
    if (!result.outcome.stateAdvancing) {
        keepRetainedState(receiverFingerprint, receiverReplica, retainedScope, committedText, result.outcome.retainedState);
        return { changed: false, stats: undefined };
    }
    const stats = await publishSyncStaged({
        database,
        fingerprint: receiverFingerprint,
        localWriter,
        outcome: result.outcome,
        currentInputKeysOfNode,
    });
    keepRetainedState(
        receiverFingerprint,
        database.currentReplicaName(),
        retainedScope,
        JSON.stringify(serializeWriterState(result.outcome.publication.writerState)),
        result.outcome.retainedState
    );
    return { changed: true, stats };
}

module.exports = {
    syncJournalReceiverFromHeld,
    SyncSourceIsNotAJournalSnapshotError,
    isSyncSourceIsNotAJournalSnapshotError,
    syncJournalReceiverToSource,
};
