const path = require('path');
const { workingRepository } = require('../../../gitstore');
const {
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
} = require('./gitstore');
const { publishDatabase } = require('./publish_database');
const { makeRootDatabase, LAST_NODE_INDEX_KEY } = require('./root_database');
const { scanFromFilesystem } = require('./render');
const { requireValidFingerprint } = require('./fingerprint');
const { IDENTIFIERS_KEY } = require('./identifier_lookup');
const { GRAPH_SCHEME_KEY } = require('./graph_scheme');
const { parseIdentifierLookup } = require('./sync_merge_identifier_lookup');
const { assertValidReplicaMaterializationState } = require('./sync_merge_validation');

/** @typedef {import('./synchronize').Capabilities} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_publish').ResetReceiverToSnapshot} ResetReceiverToSnapshot */
/** @typedef {import('./root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('./root_database').ReplicaName} ReplicaName */


/**
 * @param {{ keys: () => AsyncIterable<unknown> }} sublevel
 * @returns {Promise<boolean>}
 */
async function hasAnyKey(sublevel) {
    for await (const _key of sublevel.keys()) {
        return true;
    }
    return false;
}

/**
 * @param {import('./root_database').SchemaStorage} storage
 * @returns {Promise<boolean>}
 */
async function hasGraphRecords(storage) {
    return await hasAnyKey(storage.values)
        || await hasAnyKey(storage.freshness)
        || await hasAnyKey(storage.timestamps)
        || await hasAnyKey(storage.valid);
}

/**
 * Whether a replica belongs to a started installation: it holds its Journal state or
 * graph rows. A replica with neither has had no absent-state decision recorded in it
 * (`database-lifecycle.md` §4).
 *
 * @param {import('./root_database').SchemaStorage} storage
 * @returns {Promise<boolean>}
 */
async function isStartedReplica(storage) {
    return await hasAnyKey(storage.journal) || await hasGraphRecords(storage);
}

/**
 * Thrown when a Journal synchronization or reset is asked of an installation whose
 * database has not been started.
 *
 * A device with no live database, or with one that holds no Journal yet, has not had
 * the absent-state decision of `database-lifecycle.md` §4 made for it: whether to restore
 * its own history or to create a new identity. That decision belongs to startup, so the
 * Journal operations refuse to stand in for it rather than minting an identity of their
 * own. The interface runs startup first and then synchronizes.
 */
class JournalDatabaseNotStartedError extends Error {
    /**
     * @param {string} operation
     */
    constructor(operation) {
        super(`A Journal ${operation} needs a started database; start the database first (database-lifecycle.md §4, §10)`);
        this.name = 'JournalDatabaseNotStartedError';
        this.operation = operation;
    }
}

/**
 * @param {unknown} object
 * @returns {object is JournalDatabaseNotStartedError}
 */
function isJournalDatabaseNotStartedError(object) {
    return object instanceof JournalDatabaseNotStartedError;
}

/**
 * Thrown when a receiver which retains Journal records is reset by a caller which
 * supplied no Journal reset.
 *
 * `incremental-graph-journal-reset.md` §Atomicity requires the receiver to end up
 * holding `Jreset + project(Jreset)` in one write. A reset of a Journal receiver without
 * the Journal reset operation cannot produce that pair, and adopting the snapshot's rows
 * directly would be the pre-Journal row adoption §Reset is not pre-Journal bootstrap
 * merge forbids. The reset therefore stops instead of exposing an unsupported state.
 *
 * The properties this class carries are:
 * - nothing beyond the refusal itself, which is reported against the operation the
 *   caller owes rather than against a snapshot or a replica.
 *
 * The proof of those properties is guaranteed by:
 * - `importResetSnapshotIntoDatabase`: it raises this only when the activated replica
 *   retains at least one Journal record and no Journal reset was supplied.
 */
class JournalResetFrontMissingError extends Error {
    /**
     */
    constructor() {
        super(
            'a reset of a receiver which retains Journal records was requested without a Journal ' +
                'reset, so the receiver cannot be exposed holding Jreset + project(Jreset)'
        );
        this.name = 'JournalResetFrontMissingError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is JournalResetFrontMissingError}
 */
function isJournalResetFrontMissingError(object) {
    return object instanceof JournalResetFrontMissingError;
}

/**
 * @param {Capabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} workTree
 * @param {boolean} isExistingDb - Whether the live database already existed before this import.
 * @param {ResetReceiverToSnapshot | undefined} journalReset - The Journal reset the
 *   lifecycle performs when the receiver retains records.
 * @returns {Promise<boolean>}
 */
async function importResetSnapshotIntoDatabase(capabilities, database, workTree, isExistingDb, journalReset) {
    const snapshotRoot = path.join(workTree, DATABASE_SUBPATH);
    const rDir = path.join(snapshotRoot, 'r');
    const nextReplica = database.otherReplicaName();

    const hasSnapshotReplicaDirectory = await capabilities.checker.directoryExists(rDir);
    const importDirectory = hasSnapshotReplicaDirectory
        ? rDir
        : path.join(workTree, DATABASE_SUBPATH, '_empty_reset_snapshot');

    if (!hasSnapshotReplicaDirectory) {
        await capabilities.creator.createDirectory(importDirectory);
    }

    const preImportFingerprint = database.getFingerprint();

    await scanFromFilesystem(
        capabilities,
        database,
        importDirectory,
        nextReplica
    );

    const targetGlobal = database.replicaGlobalSublevel(nextReplica);
    if (hasSnapshotReplicaDirectory) {
        requireValidFingerprint(
            await targetGlobal.get('fingerprint'),
            'rendered/r/global/fingerprint during reset import'
        );
    }

    const receiverReplica = database.currentReplicaName();

    // A receiver which retains Journal records is reset through the Journal: it adopts
    // the snapshot's state by retaining its own history, importing the snapshot's and
    // authoring the repairs which make its projection equal the snapshot's, and it
    // exposes the result in one write over the inactive replica. A receiver which
    // retains no Journal record has no retained history to retain and is a pre-Journal
    // installation, whose snapshot restoration is not a Journal 3 reset.
    const receiverStorage = database.schemaStorageForReplica(receiverReplica);
    if (await hasAnyKey(receiverStorage.journal)) {
        if (journalReset === undefined) {
            throw new JournalResetFrontMissingError();
        }
        return await journalReset({
            database,
            capabilities,
            receiver: receiverReplica,
            source: nextReplica,
        });
    }

    const targetStorage = database.schemaStorageForReplica(nextReplica);
    const hasGlobalRecords = await hasAnyKey(targetGlobal);
    const rawVersion = await targetGlobal.get('version');
    const hasVersion = rawVersion !== undefined;
    const hasGraphScheme = await targetGlobal.get(GRAPH_SCHEME_KEY) !== undefined;
    const rawLookup = await targetGlobal.get(IDENTIFIERS_KEY);
    const hasLookup = rawLookup !== undefined;
    const hasRecords = await hasGraphRecords(targetStorage);
    const rawLastNodeIndex = await targetGlobal.get(LAST_NODE_INDEX_KEY);
    const hasLastNodeIndex = rawLastNodeIndex !== undefined;
    const rawFingerprint = await targetGlobal.get('fingerprint');
    const hasFingerprint = rawFingerprint !== undefined;
    const genuinelyEmpty = !hasGlobalRecords && !hasRecords;
    const initialized = hasVersion && hasGraphScheme && hasLookup && hasLastNodeIndex && hasFingerprint;
    if (!genuinelyEmpty && !initialized) {
        throw new Error('reset snapshot is neither genuinely empty nor fully initialized');
    }
    if (initialized) {
        if (typeof rawVersion !== 'string') {
            throw new Error('reset snapshot version must be a string');
        }
        if (typeof rawLastNodeIndex !== 'number') {
            throw new Error('reset snapshot last_node_index must be a number');
        }
        requireValidFingerprint(rawFingerprint, 'reset snapshot fingerprint');
        const lookup = parseIdentifierLookup(rawLookup, 'reset snapshot');
        await assertValidReplicaMaterializationState(targetStorage, lookup, 'reset snapshot');
        // The snapshot carries the source replica's DatabaseFingerprint. The
        // activated replica's fingerprint is always rewritten to the receiver's own:
        // an existing receiver keeps its writer identity, and a receiver whose live
        // database was absent keeps the new identity that opening it just created.
        // A reset never adopts the source's writer, so two installations never
        // author under one writer (docs/specs/incremental-graph-fingerprint.md,
        // incremental-graph-journal-theorems.md Law 8, database-lifecycle.md §10).
        // Do not remove this write as redundant: the imported fingerprint is
        // otherwise silently adopted.
        await targetGlobal.put(
            'fingerprint',
            requireValidFingerprint(preImportFingerprint, isExistingDb ? 'pre-import live database' : 'new receiver database')
        );
    }

    const previousReplica = database.currentReplicaName();
    await database.setCurrentReplicaPointer(nextReplica);
    return nextReplica !== previousReplica;
}

/**
 * Run a callback on a temporary work tree of one commit of the checkpoint repository.
 *
 * @template T
 * @param {Capabilities} capabilities
 * @param {string} commit
 * @param {(workTree: string) => Promise<T>} callback
 * @returns {Promise<T>}
 */
async function withCommitWorkTree(capabilities, commit, callback) {
    const repository = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
    const workTree = await capabilities.creator.createTemporaryDirectory();
    try {
        await capabilities.git.call(
            '-C', repository, '-c', 'safe.directory=*',
            'worktree', 'add', '--quiet', '--detach', workTree, commit
        );
        return await callback(workTree);
    } finally {
        // A failed cleanup must not hide how the reset itself went.
        try {
            await capabilities.deleter.deleteDirectory(workTree);
            await capabilities.git.call(
                '-C', repository, '-c', 'safe.directory=*',
                'worktree', 'prune'
            );
        } catch (error) {
            capabilities.logger.logInfo(
                { workTree, error },
                'Failed to remove the temporary work tree of a reset'
            );
        }
    }
}

/**
 * Reset the live database to the snapshot another host's branch holds.
 *
 * This host's own branch holds only its own database throughout. The source snapshot is
 * read at the commit its branch is at when the reset begins, and only from there. The
 * live database is checkpointed and pushed before the reset replaces anything in it, so
 * entries which were not synchronized yet are in this host's Git history, and once more
 * after the reset succeeded. A refused or failed reset leaves the live database selected
 * as it was, and the branch holding it.
 *
 * @param {Capabilities} capabilities
 * @param {{ url: string }} remoteLocation
 * @param {string} hostname - The host to reset to.
 * @param {ResetReceiverToSnapshot | undefined} journalReset
 * @returns {Promise<void>}
 */
async function synchronizeResetToHostname(capabilities, remoteLocation, hostname, journalReset) {
    const liveDatabasePath = path.join(
        capabilities.environment.workingDirectory(),
        LIVE_DATABASE_WORKING_PATH
    );
    const liveDbExisted = (await capabilities.checker.directoryExists(liveDatabasePath)) !== null;
    if (journalReset !== undefined && !liveDbExisted) {
        // Checked before anything opens the directory, so a refused reset leaves no
        // half-created installation behind.
        throw new JournalDatabaseNotStartedError('reset');
    }

    const sourceCommit = await workingRepository.fetchHostCommit(
        capabilities,
        CHECKPOINT_WORKING_PATH,
        remoteLocation,
        hostname
    );

    let database = await makeRootDatabase(capabilities, liveDatabasePath);
    try {
        // A Journal reset needs a started receiver: one that retains its Journal state or
        // graph rows. A receiver with neither has had no absent-state decision made for it
        // (an installation left half created by an earlier attempt), so the reset refuses,
        // before anything is written or pushed, rather than give it an identity of its own
        // (database-lifecycle.md §4, §10).
        if (journalReset !== undefined
            && !(await isStartedReplica(database.schemaStorageForReplica(database.currentReplicaName())))) {
            throw new JournalDatabaseNotStartedError('reset');
        }
        if (liveDbExisted) {
            await publishDatabase(capabilities, 'pre-reset checkpoint', database, remoteLocation);
        }
        const openDatabase = database;
        const switchedReplica = await withCommitWorkTree(
            capabilities,
            sourceCommit,
            async (workTree) => await importResetSnapshotIntoDatabase(
                capabilities,
                openDatabase,
                workTree,
                liveDbExisted,
                journalReset
            )
        );
        if (switchedReplica) {
            await database.close();
            database = await makeRootDatabase(capabilities, liveDatabasePath);
        }
        await publishDatabase(capabilities, `reset to ${hostname}`, database, remoteLocation);
    } finally {
        await database.close();
    }
}

module.exports = {
    JournalDatabaseNotStartedError,
    isJournalDatabaseNotStartedError,
    isStartedReplica,
    JournalResetFrontMissingError,
    isJournalResetFrontMissingError,
    synchronizeResetToHostname,
};
