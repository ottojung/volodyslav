/**
 * Projection rebuild: reconstruct a replica's derived state from its own Journal.
 *
 * `database-lifecycle.md` §11 and `incremental-graph-journal-locking.md` §Projection
 * rebuild. The Journal is the authority and the graph is `project(Journal)`, so when
 * the derived state of the active replica is damaged or missing while its Journal is
 * intact, the derived state can be thrown away and rebuilt. The derived state is the
 * graph sublevels (`values`, `freshness`, `valid`, `timestamps`), the identifier map
 * and `last_node_index`, the current-occurrence index and the change-bounded proof
 * summary.
 *
 * The rebuild never writes, removes or rewrites a Journal record and never consults the
 * damaged graph bytes. It reads the active replica's retained Journal and its
 * committed writer state, requires the history to be well formed and to replay,
 * installs the retained records and their projection into the inactive replica,
 * verifies the inactive replica as a migration verifies its target, and only then
 * moves the replica pointer. A failure at any step leaves the active replica as it was.
 * After the move the replica it left, which holds the damaged state, is cleared, so it
 * is never mistaken for a faithful mirror by staged synchronization.
 *
 * Missing or malformed authoritative history is not repaired: the rebuild fails.
 */

const path = require("path");
const { GRAPH_SCHEME_KEY, LIVE_DATABASE_WORKING_PATH, getRootDatabase, parseGraphScheme, versionToString } = require("./database");
const { holidayActivity } = require("./lock");
const {
    isJournalError,
    journalAuthorToString,
    journalSequenceToString,
    makeJournalAuthor,
    makeJournalProjectionError,
    projectRetainedJournal,
    validateJournalSource,
} = require("./journal");
const { appendRetainedStateOp, readCommittedWriterState, readRetainedJournalSource, readRetainedRecord } = require("./journal_store");
const { buildRetainedReplayState } = require("./journal_retained");
const { planSyncPublication, stageRetainedRecords } = require("./journal_publish");
const { makeCurrentInputKeysOfNode, verifyTargetReplica } = require("./migration_verification");

/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/root_database').ReplicaName} ReplicaName */

/**
 * Thrown when the active replica cannot be rebuilt from its own Journal.
 */
class ProjectionRebuildError extends Error {
    /**
     * @param {string} detail
     */
    constructor(detail) {
        super("projection rebuild failed: " + detail);
        this.name = "ProjectionRebuildError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is ProjectionRebuildError}
 */
function isProjectionRebuildError(object) {
    return object instanceof ProjectionRebuildError;
}

/**
 * @typedef {object} ProjectionRebuildResult
 * @property {ReplicaName} replica - The replica that is active after the rebuild.
 * @property {number} nodes - How many materialized nodes the rebuilt projection holds.
 * @property {number} records - How many retained Journal records were reinstalled.
 */

/**
 * How many records a well-formed Journal retains: each writer's stream has no hole, so
 * its greatest coordinate is its length.
 *
 * @param {import('./journal/oracle/record_source').JournalSource} retained
 * @returns {number}
 */
function countRetainedRecords(retained) {
    return retained.writers().reduce((total, author) => {
        const length = retained.retainedLengthOf(author);
        return length === undefined ? total : total + Number(journalSequenceToString(length));
    }, 0);
}

/**
 * Rebuild the active replica's derived state from its retained Journal and make the
 * rebuilt replica active. The caller holds exclusive maintenance ownership.
 *
 * @param {RootDatabase} rootDatabase
 * @param {import('./journal').MergeOf} mergeOf - The running release's merge rule per node.
 * @returns {Promise<ProjectionRebuildResult>}
 */
async function rebuildProjectionNoLock(rootDatabase, mergeOf) {
    const sourceReplica = rootDatabase.currentReplicaName();
    const source = rootDatabase.schemaStorageForReplica(sourceReplica);
    const version = await source.global.get("version");
    const graphSchemeText = await source.global.get(GRAPH_SCHEME_KEY);
    if (typeof version !== "string" || typeof graphSchemeText !== "string") {
        throw new ProjectionRebuildError("the active replica has no version or graph scheme");
    }
    const runningVersion = versionToString(rootDatabase.getVersion());
    if (version !== runningVersion) {
        throw new ProjectionRebuildError(
            "the active replica is at version " + JSON.stringify(version) +
                " but this release runs " + JSON.stringify(runningVersion) +
                "; a version change is a migration, not a rebuild"
        );
    }
    const fingerprint = rootDatabase.getFingerprint();
    const localWriter = makeJournalAuthor(fingerprint);
    if (isJournalError(localWriter)) {
        throw localWriter;
    }
    const graphScheme = parseGraphScheme(graphSchemeText);
    const currentInputKeysOfNode = makeCurrentInputKeysOfNode(graphScheme);

    const committed = await readCommittedWriterState(source.journal, journalAuthorToString(localWriter), true);
    if (isJournalError(committed)) {
        throw new ProjectionRebuildError("the committed writer state cannot be read: " + committed.message);
    }
    const retained = await readRetainedJournalSource(source.journal, committed);
    if (retained instanceof Error) {
        throw new ProjectionRebuildError("the retained Journal cannot be read: " + retained.message);
    }
    const malformed = await validateJournalSource(
        retained,
        (author, sequence) => readRetainedRecord(source.journal, author, sequence)
    );
    if (malformed !== undefined) {
        throw new ProjectionRebuildError("the retained Journal is not well formed: " + malformed.message);
    }
    const projection = await projectRetainedJournal({
        source: retained,
        localWriter,
        currentInputKeysOfNode,
        mergeOf,
    });
    if (projection instanceof Error) {
        throw new ProjectionRebuildError("the retained Journal does not replay: " + projection.message);
    }
    if (committed.allocatorWatermark !== projection.lastNodeIndex) {
        throw makeJournalProjectionError(
            "the committed allocator watermark disagrees with retained Journal replay",
            "unknown"
        );
    }
    const built = await buildRetainedReplayState({
        source: retained,
        localWriter,
        currentInputKeysOfNode,
        mergeOf,
    });
    if ("error" in built) {
        throw new ProjectionRebuildError("the proof summary cannot be rebuilt: " + built.error.message);
    }

    const targetReplica = rootDatabase.otherReplicaName();
    await rootDatabase.clearReplicaStorage(targetReplica);
    const target = rootDatabase.schemaStorageForReplica(targetReplica);
    await stageRetainedRecords(
        target,
        retained,
        (recordKey) => new ProjectionRebuildError("record " + recordKey + " has no storage key")
    );
    const operations = [
        target.global.putOp("version", version),
        target.global.putOp(GRAPH_SCHEME_KEY, graphSchemeText),
        target.global.putOp("fingerprint", fingerprint),
        ...await planSyncPublication({
            target,
            outcome: { records: [], projection, publication: { writerState: committed } },
        }),
    ];
    const rejected = await appendRetainedStateOp(target.journal, operations, built.state);
    if (rejected !== undefined) {
        throw rejected;
    }
    await target.batch(operations);

    const targetLookup = await rootDatabase.loadIdentifierLookupForReplica(targetReplica);
    await verifyTargetReplica(target, targetLookup, graphScheme, localWriter, targetReplica, mergeOf);
    // The replica the pointer leaves holds the damaged state. The pointer move drops the
    // mirror marker in the same write rather than recording that replica as a faithful
    // mirror, so a crash before the clear below cannot let staged synchronization catch
    // it up and publish it again. The clear only frees the space.
    await rootDatabase.setCurrentReplicaPointer(targetReplica, { abandonLeftReplica: true });
    await rootDatabase.clearReplicaStorage(sourceReplica);
    return {
        replica: targetReplica,
        nodes: projection.occurrences.length,
        records: countRetainedRecords(retained),
    };
}

/**
 * Rebuild the live database's derived state from its Journal, as the explicit
 * maintenance operation `volodyslav rebuild-database`. It runs as exclusive
 * maintenance and refuses to create a database where none exists.
 *
 * @param {import('./database/types').DatabaseCapabilities & {sleeper: import('../../sleeper').SleepCapability}} capabilities
 * @param {import('./journal').MergeOf} mergeOf - The running release's merge rule per node.
 * @returns {Promise<ProjectionRebuildResult>}
 */
async function rebuildProjection(capabilities, mergeOf) {
    return await holidayActivity(capabilities.sleeper, async () => {
        const databasePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        if (await capabilities.checker.directoryExists(databasePath) === null) {
            throw new ProjectionRebuildError("there is no local database at " + databasePath);
        }
        const rootDatabase = await getRootDatabase(capabilities, { forProjectionRebuild: true });
        try {
            return await rebuildProjectionNoLock(rootDatabase, mergeOf);
        } finally {
            await rootDatabase.close();
        }
    });
}

module.exports = {
    ProjectionRebuildError,
    isProjectionRebuildError,
    rebuildProjection,
    rebuildProjectionNoLock,
};
