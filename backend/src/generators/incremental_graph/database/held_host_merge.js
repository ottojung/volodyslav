/**
 * Merging one remote host branch into a Journal receiver without a worktree.
 *
 * The receiver reads the host's rendered snapshot key by key from its Git commit
 * (`held_git_snapshot.js`) and the Journal layer publishes the synchronization into the
 * receiver's own active replica, so the merge reads only the host's metadata and the
 * records the receiver is missing, and writes only what changed. An import too large to
 * publish in place is left to the ordinary worktree merge.
 */

const { openHeldGitSnapshot } = require('./held_git_snapshot');
const { carriesJournalState } = require('./sync_merge');
const { getRootDatabase } = require('./get_root_database');
const { DATABASE_SUBPATH } = require('./gitstore');

/** @typedef {import('./synchronize').Capabilities} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../journal_publish').SyncReceiverFromHeld} SyncReceiverFromHeld */

/**
 * Merge `remoteBranch` in place when the receiver retains Journal state and a held
 * synchronization is supplied.
 *
 * @param {Capabilities} capabilities
 * @param {{ rootDatabase: RootDatabase, journalSyncFromHeld?: SyncReceiverFromHeld }} state
 * @param {string} workDir
 * @param {string} remoteBranch
 * @param {string} hostname
 * @param {(hostname: string, message: string, isCleanupFailure: boolean) => void} recordHostFailure
 * @returns {Promise<boolean>} Whether this path handled the host, successfully or not;
 *   false when the caller must merge the host through the ordinary path.
 */
async function mergeHeldHostInPlace(capabilities, state, workDir, remoteBranch, hostname, recordHostFailure) {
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
                'Host branch imports too many records to merge in place; merging it in full'
            );
            return false;
        }
        const { changed } = result;
        if (changed) {
            await state.rootDatabase.close();
            state.rootDatabase = await getRootDatabase(capabilities);
        }
        capabilities.logger.logInfo(
            { hostname, changed, keysRead: held.requestCount() },
            'Successfully merged host branch'
        );
    } catch (err) {
        recordHostFailure(hostname, err instanceof Error ? err.message : String(err), false);
        capabilities.logger.logInfo(
            { hostname, error: err },
            'Failed to merge host branch; continuing with remaining hosts'
        );
    }
    return true;
}

module.exports = { mergeHeldHostInPlace };
