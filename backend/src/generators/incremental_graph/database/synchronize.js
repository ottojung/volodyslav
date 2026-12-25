/**
 * Synchronization module for the incremental-graph LevelDB database.
 *
 * Renders the current live database into the tracked filesystem snapshot,
 * pushes our branch to the remote generators repository, then performs a
 * structured, per-host graph merge using the incremental-graph merge engine
 * instead of git-level textual merges. When a merge changed the live database, the
 * result is rendered and pushed as well, so our branch holds what the database holds.
 *
 * Callers are responsible for acquiring a lock around this call so that
 * LevelDB is not written to while synchronization is in progress.
 */

const gitstore = require('../../../gitstore');
const path = require('path');
const { configureRemoteForAllBranches, defaultBranch } = gitstore;
const { listRemoteBranches } = gitstore.mergeHostBranches;
const { parseRemoteHostnameBranch } = require('../../../hostname');
const {
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
} = require('./gitstore');
const { publishDatabase, publishMergedDatabase } = require('./publish_database');
const {
    JournalDatabaseNotStartedError,
    isJournalDatabaseNotStartedError,
    isStartedReplica,
    JournalResetFrontMissingError,
    isJournalResetFrontMissingError,
    synchronizeResetToHostname,
} = require('./synchronize_reset_snapshot');
const { scanFromFilesystem } = require('./render');
const { getRootDatabase } = require('./get_root_database');
const {
    mergeHostIntoReplica,
    SyncMergeAggregateError,
    isSyncMergeAggregateError,
    carriesJournalState,
} = require('./sync_merge');
const { makeDbToDbAdapter, unifyStores } = require('./unification');
const { readHeldSourceSummary } = require('./held_source_summary');
const { mergeHeldHostFromCommit } = require('./held_host_merge');
const { describeHostFailure } = require('./host_failure');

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
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_publish').ResetReceiverToSnapshot} ResetReceiverToSnapshot */
/** @typedef {import('../journal_publish').SourceIncorporatedCheck} SourceIncorporatedCheck */
/** @typedef {import('../journal_publish').SyncReceiverFromHeld} SyncReceiverFromHeld */

/**
 * @typedef {object} Capabilities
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
 * Whether the remote host's branch holds a Journal snapshot the receiver has already
 * incorporated, decided from the branch's committed metadata without checking it out.
 *
 * @param {Capabilities} capabilities
 * @param {RootDatabase} rootDatabase
 * @param {string} workDir
 * @param {string} remoteBranch
 * @param {SourceIncorporatedCheck | undefined} check
 * @returns {Promise<boolean>}
 */
async function remoteSnapshotIncorporated(capabilities, rootDatabase, workDir, remoteBranch, check) {
    if (check === undefined) {
        return false;
    }
    const replica = rootDatabase.currentReplicaName();
    const summary = await readHeldSourceSummary(
        capabilities,
        workDir,
        remoteBranch,
        path.posix.join(DATABASE_SUBPATH, 'r'),
        replica
    );
    if (summary === undefined) {
        return false;
    }
    try {
        return await check({
            receiverStorage: rootDatabase.schemaStorageForReplica(replica),
            receiverJournal: rootDatabase.replicaJournalSublevel(replica),
            receiverFingerprint: rootDatabase.getFingerprint(),
            source: summary,
        });
    } catch (error) {
        // The check is only a shortcut: when it cannot decide, the ordinary
        // synchronization below decides and reports any real failure.
        capabilities.logger.logDebug(
            { remoteBranch, error },
            'Could not decide whether a host branch is incorporated; synchronizing it'
        );
        return false;
    }
}

/**
 * Merge every other host's branch into the live database, and record in
 * `state.receiverChanged` whether any of them changed it.
 *
 * @param {Capabilities} capabilities
 * @param {{ rootDatabase: RootDatabase, receiverChanged: boolean, journalSync?: import('../journal_publish').SyncReceiverToSource, journalSyncFromHeld?: SyncReceiverFromHeld, journalSourceIncorporated?: SourceIncorporatedCheck }} state
 * @returns {Promise<void>}
 */
async function mergeRemoteHostBranches(capabilities, state) {
    const workDir = path.join(
        capabilities.environment.workingDirectory(),
        CHECKPOINT_WORKING_PATH
    );

    await configureRemoteForAllBranches(capabilities, workDir);
    await capabilities.git.call(
        '-C', workDir, '-c', 'safe.directory=*',
        // Without the branches the remote no longer has, so a retired device whose branch
        // was deleted is forgotten.
        'fetch', '--quiet', '--prune', 'origin'
    );

    const remoteBranches = await listRemoteBranches(capabilities, workDir);
    const ourBranch = defaultBranch(capabilities);

    /** @type {Map<string, { hostname: string, message: string }>} */
    const failuresByHost = new Map();

    /**
     * @param {string} hostname
     * @param {string} message
     * @param {boolean} isCleanupFailure
     */
    const recordHostFailure = (hostname, message, isCleanupFailure) => {
        const existing = failuresByHost.get(hostname);
        if (existing === undefined) {
            failuresByHost.set(hostname, { hostname, message });
            return;
        }
        if (isCleanupFailure) {
            existing.message = `${existing.message}; cleanup: ${message}`;
            return;
        }
        failuresByHost.set(hostname, { hostname, message });
    };

    for (const remoteBranch of remoteBranches) {
        const hostname = parseRemoteHostnameBranch(remoteBranch);
        if (hostname === null || remoteBranch === `origin/${ourBranch}`) {
            continue;
        }

        // A host whose committed Journal frontier this receiver already covers has
        // nothing to contribute: skip the worktree checkout, the whole-tree scan and the
        // synchronization, whose outcome would be a semantic no-op.
        if (await remoteSnapshotIncorporated(
            capabilities,
            state.rootDatabase,
            workDir,
            remoteBranch,
            state.journalSourceIncorporated
        )) {
            capabilities.logger.logInfo(
                { hostname },
                'Host branch is already incorporated; skipping merge'
            );
            continue;
        }

        // A Journal receiver reads a held snapshot key by key from the host's Git commit
        // and publishes the synchronization into its own replica, so it neither checks the
        // host branch out nor scans the host's whole tree.
        if (await mergeHeldHostFromCommit(capabilities, state, workDir, remoteBranch, hostname, recordHostFailure)) {
            continue;
        }

        let tmpDir;
        let worktreeAdded = false;
        try {
            tmpDir = await capabilities.creator.createTemporaryDirectory();
            await capabilities.git.call(
                '-C', workDir, '-c', 'safe.directory=*',
                'worktree', 'add', '--quiet', '--detach', tmpDir, remoteBranch
            );
            worktreeAdded = true;


            const remoteRDir = path.join(tmpDir, DATABASE_SUBPATH, 'r');
            const inactiveReplica = state.rootDatabase.otherReplicaName();
            await scanFromFilesystem(
                capabilities,
                state.rootDatabase,
                remoteRDir,
                inactiveReplica
            );

            const localSourceStorage = state.rootDatabase.schemaStorageForReplica(
                state.rootDatabase.currentReplicaName()
            );
            const inactiveStorage = state.rootDatabase.schemaStorageForReplica(inactiveReplica);
            const localHasJournal = await carriesJournalState(localSourceStorage);
            const inactiveHasJournal = await carriesJournalState(inactiveStorage);

            /** @type {boolean} */
            let switchedReplica;
            if (localHasJournal || inactiveHasJournal) {
                if (state.journalSync === undefined) {
                    throw new Error(
                        `Cannot synchronize host '${hostname}': a merge source carries Journal state, ` +
                        'and no Journal synchronization was supplied'
                    );
                }
                switchedReplica = await state.journalSync({
                    database: state.rootDatabase,
                    capabilities,
                    receiver: state.rootDatabase.currentReplicaName(),
                    source: inactiveReplica,
                });
            } else {
                const stagingStorage = state.rootDatabase.syncStagingStorage();
                await unifyStores(makeDbToDbAdapter(inactiveStorage, stagingStorage));
                switchedReplica = await mergeHostIntoReplica(
                    capabilities.logger,
                    state.rootDatabase,
                    hostname
                );
            }
            if (switchedReplica) {
                state.receiverChanged = true;
                await state.rootDatabase.close();
                state.rootDatabase = await getRootDatabase(capabilities);
            }

            capabilities.logger.logInfo(
                { hostname },
                'Successfully merged host branch'
            );
        } catch (err) {
            recordHostFailure(
                hostname,
                describeHostFailure(capabilities, err),
                false
            );
            capabilities.logger.logInfo(
                { hostname, error: err },
                'Failed to merge host branch; continuing with remaining hosts'
            );
        } finally {
            if (worktreeAdded && tmpDir !== undefined) {
                try {
                    await capabilities.git.call(
                        '-C', workDir, '-c', 'safe.directory=*',
                        'worktree', 'remove', '--force', tmpDir
                    );
                } catch (cleanupErr) {
                    capabilities.logger.logInfo(
                        { hostname, error: cleanupErr },
                        'Failed to remove worktree during cleanup'
                    );
                    try {
                        await capabilities.deleter.deleteDirectory(tmpDir);
                    } catch {
                        // Ignore secondary cleanup failures.
                    }
                }
            } else if (tmpDir !== undefined) {
                try {
                    await capabilities.deleter.deleteDirectory(tmpDir);
                } catch {
                    // Ignore cleanup failures.
                }
            }

            try {
                await state.rootDatabase.clearSyncStaging();
            } catch (cleanupErr) {
                recordHostFailure(
                    hostname,
                    cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
                    true
                );
                capabilities.logger.logInfo(
                    { hostname, error: cleanupErr },
                    'Failed to clear synchronization staging during cleanup'
                );
            }
        }
    }

    const failures = [...failuresByHost.values()];
    if (failures.length > 0) {
        throw new SyncMergeAggregateError(failures);
    }
}

/**
 * Checkpoint the database and synchronize it with the remote generators repository.
 *
 * The caller must ensure the database is locked (not written to) for the
 * duration of this call.
 *
 * A reset (`options.resetToHostname`) resets a receiver which retains Journal records
 * through `options.journalReset`, which the caller supplies because that operation
 * belongs to the Journal layer rather than to the database layer. A caller which resets a
 * Journal receiver without it is refused rather than left holding the snapshot's rows
 * under no records.
 *
 * @param {Capabilities} capabilities
 * @param {{ resetToHostname?: string, journalReset?: ResetReceiverToSnapshot, journalSync?: import('../journal_publish').SyncReceiverToSource, journalSyncFromHeld?: SyncReceiverFromHeld, journalSourceIncorporated?: SourceIncorporatedCheck }} [options]
 * @return {Promise<void>}
 * @throws {import('../../../gitstore/working_repository').WorkingRepositoryError} If git sync fails
 * @throws {JournalResetFrontMissingError} If a Journal receiver is reset without a Journal reset
 * @throws {JournalDatabaseNotStartedError} If a Journal synchronization or reset finds no started database
 * @throws {SyncMergeAggregateError} If one or more per-host graph merges fail
 */
async function synchronizeNoLock(capabilities, options) {
    const remotePath = capabilities.environment.generatorsRepository();
    capabilities.logger.logDebug({ remotePath, options }, 'Sync: starting synchronizeNoLock');
    const remoteLocation = { url: remotePath };

    if (options?.resetToHostname !== undefined) {
        capabilities.logger.logDebug({ resetToHostname: options.resetToHostname }, 'Sync: reset-to-hostname mode selected');
        await synchronizeResetToHostname(
            capabilities,
            remoteLocation,
            options.resetToHostname,
            options.journalReset
        );
        capabilities.logger.logInfo(
            { remotePath, options },
            'Synchronized generators database with remote'
        );
        return;
    }

    capabilities.logger.logDebug({}, 'Sync: normal mode selected (checkpoint + merge path)');

    if (options?.journalSync !== undefined) {
        const liveDatabasePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        if ((await capabilities.checker.directoryExists(liveDatabasePath)) === null) {
            // Checked before anything opens the directory: a Journal synchronization does
            // not stand in for startup's absent-state decision (database-lifecycle.md §4).
            throw new JournalDatabaseNotStartedError('synchronization');
        }
    }

    /** @type {RootDatabase | undefined} */
    let rootDatabase;
    try {
        rootDatabase = await getRootDatabase(capabilities);
        if (options?.journalSync !== undefined && !(await isStartedReplica(rootDatabase.getSchemaStorage()))) {
            // A directory an interrupted attempt left behind holds no Journal state and
            // no graph row; it is refused before anything is checkpointed or pushed.
            throw new JournalDatabaseNotStartedError('synchronization');
        }
        await publishDatabase(capabilities, 'sync checkpoint', rootDatabase, remoteLocation);

        const state = {
            rootDatabase,
            receiverChanged: false,
            journalSync: options?.journalSync,
            journalSyncFromHeld: options?.journalSyncFromHeld,
            journalSourceIncorporated: options?.journalSourceIncorporated,
        };
        try {
            /** @type {SyncMergeAggregateError | null} */
            let mergeFailure = null;
            try {
                await mergeRemoteHostBranches(capabilities, state);
            } catch (error) {
                if (!isSyncMergeAggregateError(error)) {
                    throw error;
                }
                mergeFailure = error;
            }
            await publishMergedDatabase(capabilities, state, remoteLocation, mergeFailure);
        } finally {
            rootDatabase = state.rootDatabase;
        }
    } finally {
        if (rootDatabase !== undefined) {
            await rootDatabase.close();
        }
    }

    capabilities.logger.logInfo(
        { remotePath, options },
        'Synchronized generators database with remote'
    );
}

module.exports = {
    JournalDatabaseNotStartedError,
    isJournalDatabaseNotStartedError,
    JournalResetFrontMissingError,
    synchronizeNoLock,
    isJournalResetFrontMissingError,
    SyncMergeAggregateError,
    isSyncMergeAggregateError,
};
