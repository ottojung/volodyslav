/**
 * Resetting a Journal 3 receiver to the snapshot a filesystem checkpoint carries.
 *
 * `incremental-graph-journal-reset.md` §Reset is the controlled transition away from a
 * receiver's own retained journal and towards a requested source state: the observed
 * history is retained, the missing source history is imported, and only the
 * receiver-authored semantic records which make the receiver's projection
 * observationally equal to the requested source projection are appended. This module is
 * that transition for a receiver reached through the reset lifecycle. It reads the
 * receiver's retained journal and the held snapshot as the two sources `resetToSource`
 * targets, and hands the outcome to the one publication write which exposes it.
 *
 * The operation it exports is handed to the reset lifecycle by the caller which owns a
 * reset, because the `database` barrel and the Journal barrel require each other and the
 * module graph which reaches both from inside the database barrel would read a half-built
 * module in whichever direction the process happened to load first.
 */

const {
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
    requireValidFingerprint,
    versionToString,
} = require('../database');
const { readHeldResetSource } = require('./held_reset_source');
const { makeEmptyRetainedReplayState } = require('../journal_retained');
const { greatestObservedHighWater } = require('./observed_high_water');
const { installResetOutcome } = require('./reset_publication');
const {
    isJournalError,
    makeJournalAuthor,
    makeJournalProjectionError,
    makeJournalVersionCompatibilityError,
} = require('../journal');
const { resetToSource } = require('../journal_reset');
const { SnapshotIdentityClass } = require('../journal_sync');
const { makeCurrentInputKeysOfNode } = require('../journal_bootstrap_startup');
const {
    journalRetainsRecords,
    readCommittedWriterState,
    readJournalSource,
    readRetainedReplayState,
} = require('../journal_store');

/** @typedef {import('../database/synchronize').Capabilities} Capabilities */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('../database/root_database').ReplicaName} ReplicaName */
/** @typedef {import('../journal/records').JournalRecord} JournalRecord */
/** @typedef {import('../journal/emission').CommittedWriterState} CommittedWriterState */

/**
 * Thrown when a receiver which retains Journal records is asked to reset from a
 * filesystem snapshot which retains none.
 *
 * `incremental-graph-journal-reset.md` §Preconditions requires "one stable causally
 * closed source snapshot" and §Source target requires the source's own retained journal
 * to import records from. A pre-Journal checkpoint materializes rows and retains no
 * record, so there is no `S` for reset to target, and adopting the rows would be the
 * pre-Journal canonical-bootstrap join which §Reset is not pre-Journal bootstrap merge
 * forbids reset from being. Restoring such an installation is the absent-state
 * restoration lifecycle of `database-lifecycle.md`, not a reset.
 */
class ResetSourceIsNotAJournalSnapshotError extends Error {
    /**
     * @param {string} fingerprint
     */
    constructor(fingerprint) {
        super(
            `Cannot reset a Journal receiver to snapshot ${fingerprint}: the snapshot retains no ` +
                'Journal records, so it is a pre-Journal checkpoint and not a Journal 3 source snapshot'
        );
        this.name = 'ResetSourceIsNotAJournalSnapshotError';
        this.fingerprint = fingerprint;
    }
}

/**
 * @param {unknown} object
 * @returns {object is ResetSourceIsNotAJournalSnapshotError}
 */
function isResetSourceIsNotAJournalSnapshotError(object) {
    return object instanceof ResetSourceIsNotAJournalSnapshotError;
}

/**
 * @param {unknown} value
 * @param {string} what
 * @returns {string}
 */
function requireText(value, what) {
    if (typeof value !== 'string') {
        throw new Error(`reset requires the receiver's persisted ${what}, which is not a string`);
    }
    return value;
}

/**
 * The current graph schema's direct inputs per node, as replay requires them.
 *
 * `makeCurrentInputKeysOfNode` reports a node the scheme does not name as having no
 * template at all. A node the current schema does not name has no direct inputs in the
 * current schema either, so its input set is empty and the schema's proof rule for it
 * has nothing to require. Reset reads this function as the whole current input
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
 * @typedef {object} JournalResetRequest
 * @property {RootDatabase} database
 * @property {Capabilities} capabilities
 * @property {ReplicaName} receiver - The activated replica, which retains `JR`.
 * @property {ReplicaName} source - The replica the held snapshot was scanned into, and
 *   which the reset is published into.
 * @property {boolean} [emptyReceiver] - The receiver holds no Journal record and no
 *   graph record (its live database was absent and opening it just created it with its
 *   own new writer identity). It has no stored version or graph scheme of its own, so
 *   it takes the running release's version, which the source must also have, and the
 *   source's graph scheme. Nothing is written to it before the cutover.
 */

/**
 * The properties that this type carries are:
 * - calling it resets a receiver which retains Journal records and returns whether the
 *   receiver's exposed replica changed;
 * - it publishes the whole reset into the inactive replica in one batch and moves the
 *   replica pointer only after that batch has succeeded, so the receiver is never
 *   observed holding a journal which disagrees with its own graph.
 *
 * The proof of those properties is guaranteed by:
 * - This typedef cannot enforce the properties by construction.
 * - Therefore the function which returns it is part of the proof, and there is exactly
 *   one such function:
 *   - `resetJournalReceiverToSnapshot`: it installs the outcome through
 *     `installResetOutcome`, which batches every operation of the publication and moves
 *     the replica pointer after the batch, and it reports the receiver as changed only
 *     when the reset completed.
 *
 * @typedef {(request: JournalResetRequest) => Promise<boolean>} ResetReceiverToSnapshot
 */

/**
 * Reset a Journal 3 receiver to the held snapshot a filesystem checkpoint carries.
 *
 * The snapshot is read as the one held `JournalSnapshot` reset targets: its retained
 * journal, its committed projection, its version and its graph scheme all come from the
 * same namespace, so the target cannot be paired with the metadata of another cut. The
 * receiver contributes its own retained journal, its own writer identity and its own
 * committed writer state, and the result is published into the snapshot's inactive
 * namespace in one write, after which that namespace becomes the receiver.
 *
 * @param {JournalResetRequest} request
 * @returns {Promise<boolean>} Whether the active replica pointer changed.
 */
async function resetJournalReceiverToSnapshot(request) {
    const { database, capabilities, receiver: receiverReplica, source: sourceReplica } = request;
    const receiverStorage = database.schemaStorageForReplica(receiverReplica);
    const sourceStorage = database.schemaStorageForReplica(sourceReplica);

    const sourceFingerprint = requireValidFingerprint(
        await sourceStorage.global.get('fingerprint'),
        'held reset source snapshot fingerprint'
    );
    if (!await journalRetainsRecords(sourceStorage.journal)) {
        throw new ResetSourceIsNotAJournalSnapshotError(sourceFingerprint);
    }

    const receiverFingerprint = database.getFingerprint();
    const receiverMetadata = request.emptyReceiver === true ? sourceStorage : receiverStorage;
    const receiverVersion = requireText(await receiverMetadata.global.get('version'), 'version');
    const receiverGraphScheme = requireText(
        await receiverMetadata.global.get(GRAPH_SCHEME_KEY),
        'graph scheme'
    );
    if (request.emptyReceiver === true) {
        const runningVersion = versionToString(database.getVersion());
        if (receiverVersion !== runningVersion) {
            throw makeJournalVersionCompatibilityError(
                'a reset of an installation with no database needs a source at the running version',
                runningVersion,
                receiverVersion
            );
        }
    }
    const currentInputKeysOfNode = currentInputKeysOfGraphScheme(
        parseGraphScheme(receiverGraphScheme)
    );

    const sourceCommitted = await readCommittedWriterState(sourceStorage.journal, sourceFingerprint, true);
    if (isJournalError(sourceCommitted)) {
        throw sourceCommitted;
    }
    const held = await readHeldResetSource({
        storage: sourceStorage,
        journalSublevel: database.replicaJournalSublevel(sourceReplica),
        currentInputKeysOfNode,
        fingerprint: sourceFingerprint,
        committed: sourceCommitted,
    });
    if ('error' in held) {
        throw held.error;
    }

    // A receiver created for this reset retains no record yet, and its committed
    // state is the initial one; a receiver which retains records must have its record.
    const committed = await readCommittedWriterState(
        receiverStorage.journal,
        receiverFingerprint,
        await journalRetainsRecords(receiverStorage.journal)
    );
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
    // `incremental-graph-journal-storage.md` §Change-bounded proof summary and
    // `incremental-graph-journal-reset.md` §Pass 1 closure guarantee require the
    // receiver's active summary to be maintained incrementally and forbid a reset from
    // replaying or revalidating unrelated retained history, so the summary is read from
    // the same sublevel the receiver retains its records in. A receiver which retains
    // records but has no summary is the missing-summary case that section reserves for
    // explicit rebuild/maintenance, and it fails closed here rather than being
    // reconstructed by traversal.
    const receiverRetainsRecords = await journalRetainsRecords(receiverStorage.journal);
    const persistedRetained = await readRetainedReplayState(receiverStorage.journal, {
        localWriter,
        currentInputKeysOfNode,
    });
    // A receiver which retains no record has the empty summary, as a fresh database does.
    const retained = persistedRetained === undefined && !receiverRetainsRecords
        ? makeEmptyRetainedReplayState(localWriter, currentInputKeysOfNode)
        : persistedRetained;
    if (retained === undefined) {
        throw makeJournalProjectionError(
            'the receiver retains a Journal but has no persisted change-bounded proof summary, ' +
                'which requires explicit rebuild/maintenance (`volodyslav rebuild-database`) rather than a reset',
            ''
        );
    }
    if (retained instanceof Error) {
        throw retained;
    }

    const result = await resetToSource({
        receiver,
        retainedState: retained,
        source: held.source,
        localWriter,
        committed,
        observedHighWater: greatestObservedHighWater(
            committed.authorityHighWater,
            sourceCommitted.authorityHighWater
        ),
        publicationInstant: capabilities.datetime.now().toMillis(),
        currentInputKeysOfNode,
        receiverIdentity: new SnapshotIdentityClass(receiverVersion, receiverGraphScheme),
    });
    if ('error' in result) {
        throw result.error;
    }

    await installResetOutcome({
        rootDatabase: database,
        targetReplica: sourceReplica,
        publication: {
            target: sourceStorage,
            retainedSource: receiver,
            receiverVersion,
            receiverGraphScheme,
            receiverFingerprint,
            outcome: result.outcome,
        },
    });
    return true;
}

module.exports = {
    ResetSourceIsNotAJournalSnapshotError,
    isResetSourceIsNotAJournalSnapshotError,
    resetJournalReceiverToSnapshot,
};
