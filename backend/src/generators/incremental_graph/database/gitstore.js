/**
 * Gitstore integration for the incremental-graph database.
 *
 * The live LevelDB now lives outside the Git repository.  The repository tracks
 * a rendered filesystem snapshot of the database instead:
 *
 *   <workingDirectory>/
 *     generators-leveldb/           ← live LevelDB working directory
 *     generators-database/          ← git working tree
 *       .git/
 *       rendered/                   ← rendered filesystem snapshot tracked by git
 *
 * Callers create snapshots by rendering the live database into the tracked
 * snapshot directory inside a checkpointSession. If nothing has changed
 * since the last commit, the call is a no-op.
 *
 * ## Checkpoint policy
 *
 * Migration snapshots are taken only at migration boundaries. `checkpointMigration`
 * wraps each migration in a single checkpointSession and records two commits:
 * one before the migration logic runs and one after it completes successfully.
 * Normal incremental-graph writes (i.e. `invalidate` + `pull` cycles) do NOT
 * produce checkpoints directly. Migration boundaries, by contrast, represent
 * discrete, application-level schema transitions that are worth preserving as
 * durable rendered snapshots.
 */

const path = require('path');
const gitstore = require('../../../gitstore');
const { checkpointSession } = gitstore;
const {
    journalStateBeforeRender,
    recordRenderBase,
    renderChangedKeys,
    renderToFilesystem,
} = require('./render');
const { readHeldSourceSummary } = require('./held_source_summary');

/** @typedef {import('../../../gitstore/transaction_retry').RemoteLocation} RemoteLocation */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../filesystem/checker').FileChecker} FileChecker */
/** @typedef {import('../../../filesystem/mover').FileMover} FileMover */
/** @typedef {import('../../../filesystem/creator').FileCreator} FileCreator */
/** @typedef {import('../../../filesystem/deleter').FileDeleter} FileDeleter */
/** @typedef {import('../../../filesystem/reader').FileReader} FileReader */
/** @typedef {import('../../../filesystem/writer').FileWriter} FileWriter */
/** @typedef {import('../../../filesystem/dirscanner').DirScanner} DirScanner */
/** @typedef {import('../../../logger').Logger} Logger */
/** @typedef {import('../../../environment').Environment} Environment */
/** @typedef {import('../../../datetime').Datetime} Datetime */
/** @typedef {import('../../../sleeper').SleepCapability} SleepCapability */
/** @typedef {import('../../../subprocess/command').Command} Command */
/** @typedef {import('../../../level_database').LevelDatabase} LevelDatabase */
/** @typedef {import('../../../generators/interface').Interface} Interface */

/**
 * @typedef {object} CheckpointCapabilities
 * @property {Command} git
 * @property {FileCreator} creator
 * @property {FileDeleter} deleter
 * @property {FileChecker} checker
 * @property {FileMover} mover
 * @property {FileWriter} writer
 * @property {FileReader} reader
 * @property {DirScanner} scanner
 * @property {Environment} environment
 * @property {Logger} logger
 * @property {SleepCapability} sleeper
 * @property {Datetime} datetime
 * @property {Interface} interface
 * @property {LevelDatabase} levelDatabase
 * @property {import('../../../random/seed').NonDeterministicSeed} seed
 */

/**
 * Path (relative to `workingDirectory()`) of the git repository that stores the
 * rendered database snapshot.
 * @type {string}
 */
const CHECKPOINT_WORKING_PATH = "generators-database";

/**
 * Subdirectory name inside `CHECKPOINT_WORKING_PATH` where the rendered
 * filesystem snapshot is written and tracked by git.
 * @type {string}
 */
const DATABASE_SUBPATH = "rendered";

/**
 * Path (relative to `workingDirectory()`) of the live LevelDB directory.
 * @type {string}
 */
const LIVE_DATABASE_WORKING_PATH = "generators-leveldb";

/**
 * @param {{ environment: Environment }} capabilities
 * @returns {string}
 */
function pathToRenderedDatabase(capabilities) {
    return path.join(
        capabilities.environment.workingDirectory(),
        CHECKPOINT_WORKING_PATH,
        DATABASE_SUBPATH
    );
}

/**
 * @param {{ environment: Environment }} capabilities
 * @returns {string}
 */
function pathToLiveDatabase(capabilities) {
    return path.join(
        capabilities.environment.workingDirectory(),
        LIVE_DATABASE_WORKING_PATH
    );
}

/**
 * The live database lacks history this host already saved in its checkpoint repository.
 */
class DatabaseBehindCheckpointError extends Error {
    constructor() {
        super(
            "The local database is an older copy than the one this host already saved in " +
            "Git, so it was not saved over it. Its newer entries are in this host's branch " +
            "of the generators repository. To go on from there, stop the server, move the " +
            `${LIVE_DATABASE_WORKING_PATH} directory away and start the server: it restores ` +
            "the saved database. Entries added after the older copy was put back exist only in " +
            "the directory you moved away."
        );
        this.name = "DatabaseBehindCheckpointError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is DatabaseBehindCheckpointError}
 */
function isDatabaseBehindCheckpointError(object) {
    return object instanceof DatabaseBehindCheckpointError;
}

/**
 * Refuse to render a database over a checkpoint which holds more of its own history.
 *
 * The checkpoint a render replaces holds this host's own earlier database, so a database
 * without that checkpoint's last records is an older copy somebody put back. Rendering
 * it would take those records off this host's branch, and the next ones it writes would
 * reuse their record ids.
 *
 * A checkpoint which continues the recorded render base needs no such check: the base is
 * stored in the database itself, so an older copy does not name the current commit.
 *
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} workDir
 * @returns {Promise<void>}
 * @throws {DatabaseBehindCheckpointError}
 */
async function refuseDatabaseBehindCheckpoint(capabilities, database, workDir) {
    const replica = database.currentReplicaName();
    const checkpoint = await readHeldSourceSummary(
        capabilities, workDir, 'HEAD', path.posix.join(DATABASE_SUBPATH, 'r'), replica
    );
    if (checkpoint === undefined) {
        return;
    }
    // Lazy require: the Journal publication front requires the database barrel.
    const { isBehindCheckpoint } = require('../journal_publish');
    if (await isBehindCheckpoint(
        database.schemaStorageForReplica(replica), database.getFingerprint(), checkpoint
    )) {
        throw new DatabaseBehindCheckpointError();
    }
}

/**
 * Refuse to migrate a database which this device's own latest checkpoint has left behind.
 *
 * An older copy of the database, put back after an upgrade and started directly on a
 * Journal release, is bootstrapped under a new fingerprint. The records of the checkpoint
 * then say nothing about it, but the versions do: a checkpoint which holds a Journal
 * under another version than this database still has was made after this copy.
 * A copy which the previous release used and synchronized again is not refused, because
 * the latest checkpoint is then that release's.
 *
 * Only a database fresh from its bootstrap is compared this way. A database in use keeps
 * its fingerprint, so `refuseDatabaseBehindCheckpoint` answers for it from the records.
 *
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} database
 * @returns {Promise<void>}
 * @throws {DatabaseBehindCheckpointError}
 */
async function refuseBootstrapBehindCheckpoint(capabilities, database) {
    // Lazy requires: these modules require the database barrel or this module.
    const { retainedRecords } = require('../journal_store');
    const { unusedUpgradeStage } = require('../journal_unfinished_upgrade');
    const { RENDERED_REPLICA, withOwnLatestCheckpoint } = require('./own_checkpoint');
    const replica = database.currentReplicaName();
    const records = retainedRecords(database.schemaStorageForReplica(replica).journal);
    if (await unusedUpgradeStage(records) === undefined) {
        return;
    }
    const version = await database.getGlobalVersion();
    const repository = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
    await withOwnLatestCheckpoint(capabilities, repository, async (checkpoint) => {
        const saved = checkpoint === null
            ? undefined
            : await readHeldSourceSummary(capabilities, checkpoint, 'HEAD', RENDERED_REPLICA, replica);
        if (saved !== undefined && saved.version !== version && saved.fingerprint !== database.getFingerprint()) {
            throw new DatabaseBehindCheckpointError();
        }
    });
}

/**
 * Record the current rendered state of the database as a git commit.
 *
 * The rendered snapshot is written into `generators-database/rendered/` inside
 * a gitstore transaction. The active replica is rendered under `r/` so that
 * the snapshot always reflects the current live data regardless of which
 * replica is active. If no files have changed since the last commit, the
 * call is a no-op (no empty commit is created). The git repository is created
 * automatically on the first call.
 *
 * @param {CheckpointCapabilities} capabilities
 * @param {string} message - The git commit message.
 * @param {RootDatabase} [rootDatabase] - Open live database to render. When
 * omitted, the database is opened for the duration of this call.
 * @param {RemoteLocation | "empty"} [initialState="empty"]
 * @returns {Promise<void>}
 */
async function checkpointDatabase(
    capabilities,
    message,
    rootDatabase,
    initialState = "empty"
) {
    /** @type {RootDatabase | undefined} */
    let ownedDatabase = undefined;
    /** @type {RootDatabase} */
    let database;

    if (rootDatabase === undefined) {
        // Lazy require to avoid a circular dependency at module load time:
        // gitstore.js is required by database/index.js, so a top-level require
        // of './index' here would create a cycle.
        const { getRootDatabase } = require('./index');
        ownedDatabase = await getRootDatabase(capabilities);
        database = ownedDatabase;
    } else {
        database = rootDatabase;
    }

    try {
        capabilities.logger.logDebug({ message }, "Starting database checkpoint");
        await checkpointSession(
            capabilities,
            CHECKPOINT_WORKING_PATH,
            initialState,
            async ({ workDir, commit }) => {
                capabilities.logger.logDebug({ message }, "Rendering database snapshot for checkpoint");
                const activeReplica = database.currentReplicaName();
                const outputDir = path.join(workDir, DATABASE_SUBPATH, 'r');
                // Render only the keys the Journal records since the last checkpoint reach when the work tree
                // is still at the commit that checkpoint produced; otherwise reconcile the
                // whole replica (`render/incremental.js`).
                const journalStateBefore = await journalStateBeforeRender(database, activeReplica);
                // Lazy require for the same reason as `getRootDatabase` above: the Journal
                // publication front requires the database barrel.
                const { keysChangedSinceRender } = require('../journal_publish');
                const changed = await renderChangedKeys(
                    capabilities,
                    database,
                    workDir,
                    outputDir,
                    activeReplica,
                    keysChangedSinceRender
                );
                if (changed === undefined) {
                    await refuseDatabaseBehindCheckpoint(capabilities, database, workDir);
                    await renderToFilesystem(capabilities, database, outputDir, activeReplica);
                } else {
                    capabilities.logger.logDebug(
                        { message, rendered: changed.rendered, records: changed.records, nodes: changed.nodes },
                        "Rendered only the changed keys for checkpoint"
                    );
                }
                capabilities.logger.logDebug({ message }, "Rendered database snapshot for checkpoint, committing");
                await commit(message);
                await recordRenderBase(capabilities, database, workDir, activeReplica, journalStateBefore);
                capabilities.logger.logDebug({ message }, "Checkpoint committed");
            }
        );
        capabilities.logger.logDebug({ message }, "Finished database checkpoint");
    } finally {
        if (ownedDatabase !== undefined) {
            await ownedDatabase.close();
        }
    }
}

/**
 * Checkpoint the database before and after running a migration callback.
 *
 * Records two commits in a single `checkpointSession` — one before the
 * migration callback runs and one after it completes successfully.  Both
 * commits write directly to the persistent working copy (no temp clone or
 * push step), so there is no clone/push overhead.
 *
 * Because the pre-migration commit is made before the callback runs, it
 * remains visible in the checkpoint repository even if the callback fails.
 * This is intentional: the pre-migration snapshot provides a useful
 * diagnostic record of the database state before the failed migration.
 *
 * The pre-migration snapshot renders the active replica (before the switch).
 * The post-migration snapshot renders the newly active replica (after the switch).
 * Both are rendered to `r/` so the snapshot path is stable across migrations.
 *
 * An older copy of the database than the one this device saved is refused before
 * anything is committed.
 *
 * @template T
 * @param {CheckpointCapabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} preMessage
 * @param {string} postMessage
 * @param {() => Promise<T>} callback
 * @returns {Promise<T>}
 */
async function checkpointMigration(
    capabilities,
    rootDatabase,
    preMessage,
    postMessage,
    callback
) {
    capabilities.logger.logDebug({ preMessage, postMessage }, "Starting migration checkpoint");
    await refuseBootstrapBehindCheckpoint(capabilities, rootDatabase);
    const ret = await checkpointSession(
        capabilities,
        CHECKPOINT_WORKING_PATH,
        "empty",
        async ({ workDir, commit }) => {
            await refuseDatabaseBehindCheckpoint(capabilities, rootDatabase, workDir);
            capabilities.logger.logDebug({ preMessage, postMessage }, "Rendering pre-migration database snapshot");
            await renderToFilesystem(
                capabilities,
                rootDatabase,
                path.join(workDir, DATABASE_SUBPATH, 'r'),
                rootDatabase.currentReplicaName()
            );
            capabilities.logger.logDebug({ preMessage, postMessage }, "Committing pre-migration snapshot");
            await commit(preMessage);
            capabilities.logger.logDebug({ preMessage, postMessage }, "Pre-migration snapshot committed, running migration callback");
            const result = await callback();
            capabilities.logger.logDebug({ preMessage, postMessage }, "Migration callback complete, rendering post-migration database snapshot");
            await renderToFilesystem(
                capabilities,
                rootDatabase,
                path.join(workDir, DATABASE_SUBPATH, 'r'),
                rootDatabase.currentReplicaName()
            );
            capabilities.logger.logDebug({ preMessage, postMessage }, "Committing post-migration snapshot");
            await commit(postMessage);
            capabilities.logger.logDebug({ preMessage, postMessage }, "Post-migration snapshot committed");
            return result;
        }
    );
    capabilities.logger.logDebug({ preMessage, postMessage }, "Finished migration checkpoint");
    return ret;
}

module.exports = {
    isDatabaseBehindCheckpointError,
    checkpointDatabase,
    checkpointMigration,
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
    pathToRenderedDatabase,
    pathToLiveDatabase,
};
