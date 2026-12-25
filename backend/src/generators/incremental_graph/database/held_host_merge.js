/**
 * Merging one remote host branch into a Journal receiver without a worktree.
 *
 * The receiver reads the host's rendered snapshot key by key from its Git commit
 * (`held_git_snapshot.js`) and the Journal layer stages the synchronization into the
 * receiver's inactive replica and moves the replica pointer, so the merge reads only the
 * host's metadata and the records the receiver is missing, and writes only what changed.
 * An import larger than the held bound, and a host commit whose committed writer state is
 * missing, malformed or not held, are left to the ordinary worktree merge.
 */

const { openHeldGitSnapshot } = require('./held_git_snapshot');
const { carriesJournalState } = require('./sync_merge');
const { getRootDatabase } = require('./get_root_database');
const { DATABASE_SUBPATH } = require('./gitstore');
const { describeHostFailure } = require('./host_failure');

/** @typedef {import('./synchronize').Capabilities} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_publish').SyncReceiverFromHeld} SyncReceiverFromHeld */

/**
 * Merge `remoteBranch` from its Git commit when the receiver retains Journal state and a
 * held synchronization is supplied.
 *
 * @param {Capabilities} capabilities
 * @param {{ rootDatabase: RootDatabase, receiverChanged: boolean, journalSyncFromHeld?: SyncReceiverFromHeld }} state
 * @param {string} workDir
 * @param {string} remoteBranch
 * @param {string} hostname
 * @param {(hostname: string, message: string, isCleanupFailure: boolean) => void} recordHostFailure
 * @returns {Promise<boolean>} Whether this path handled the host, successfully or not;
 *   false when the caller must merge the host through the ordinary path.
 */
async function mergeHeldHostFromCommit(capabilities, state, workDir, remoteBranch, hostname, recordHostFailure) {
    if (state.journalSyncFromHeld === undefined || !await carriesJournalState(
        state.rootDatabase.schemaStorageForReplica(state.rootDatabase.currentReplicaName())
    )) {
        return false;
    }
    try {
        const held = await openHeldGitSnapshot(
            capabilities,
            workDir,
            remoteBranch,
            DATABASE_SUBPATH + '/r',
            state.rootDatabase.currentReplicaName()
        );
        const result = await state.journalSyncFromHeld({
            database: state.rootDatabase,
            capabilities,
            held,
        });
        if (result === undefined) {
            capabilities.logger.logInfo(
                { hostname, keysRead: held.requestCount() },
                'Host branch imports too many records, or is damaged, to merge from its commit; merging it from a worktree'
            );
            return false;
        }
        const { changed } = result;
        if (changed) {
            state.receiverChanged = true;
            await state.rootDatabase.close();
            state.rootDatabase = await getRootDatabase(capabilities);
        }
        capabilities.logger.logInfo(
            { hostname, changed, keysRead: held.requestCount() },
            'Successfully merged host branch'
        );
    } catch (err) {
        recordHostFailure(hostname, describeHostFailure(capabilities, err), false);
        capabilities.logger.logInfo(
            { hostname, error: err },
            'Failed to merge host branch; continuing with remaining hosts'
        );
    }
    return true;
}

module.exports = { mergeHeldHostFromCommit };
