/**
 * Publishing the live database on this host's branch of the generators remote.
 *
 * This host's branch only ever receives checkpoints of this host's own database, and
 * every push is an ordinary one, so it can only add to the branch.
 */

const path = require('path');
const { workingRepository } = require('../../../gitstore');
const { checkpointDatabase, CHECKPOINT_WORKING_PATH } = require('./gitstore');
const { refuseDatabaseBehindCheckpoint } = require('./behind_checkpoint');
const { SyncMergeAggregateError } = require('./sync_merge');

/** @typedef {import('./synchronize').Capabilities} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../gitstore/transaction_retry').RemoteLocation} RemoteLocation */

/**
 * Checkpoint the database and push this host's branch.
 *
 * Without a change since the last published checkpoint there is no commit and nothing to
 * push.
 *
 * A checkpoint repository which a migration began while the remote could not be reached
 * joins this host's branch here for the first time. The database is compared with that
 * branch before, because joining it puts the database in place of what it holds.
 *
 * @param {Capabilities} capabilities
 * @param {string} message - The git commit message.
 * @param {RootDatabase} rootDatabase - Open live database to render.
 * @param {RemoteLocation} remoteLocation
 * @returns {Promise<void>}
 * @throws {import('../../../gitstore/working_repository').WorkingRepositoryError} When the
 *   branch cannot be pushed.
 * @throws {import('./behind_checkpoint').DatabaseBehindCheckpointError}
 */
async function publishDatabase(capabilities, message, rootDatabase, remoteLocation) {
    await checkpointDatabase(capabilities, message, rootDatabase, remoteLocation);
    const workDir = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
    await workingRepository.synchronize(capabilities, CHECKPOINT_WORKING_PATH, remoteLocation, {
        checkSnapshot: (ref) => refuseDatabaseBehindCheckpoint(capabilities, rootDatabase, workDir, ref),
    });
}

/**
 * Publish the live database after the merges, and report how they went.
 *
 * A failure to publish does not hide the hosts which failed to merge: it is reported
 * next to them, under this host's name.
 *
 * @param {Capabilities} capabilities
 * @param {{ rootDatabase: RootDatabase, receiverChanged: boolean }} state
 * @param {RemoteLocation} remoteLocation
 * @param {SyncMergeAggregateError | null} mergeFailure
 * @returns {Promise<void>}
 */
async function publishMergedDatabase(capabilities, state, remoteLocation, mergeFailure) {
    if (state.receiverChanged) {
        try {
            await publishDatabase(capabilities, 'sync checkpoint', state.rootDatabase, remoteLocation);
        } catch (error) {
            if (mergeFailure === null) {
                throw error;
            }
            throw new SyncMergeAggregateError([
                ...mergeFailure.failures,
                {
                    hostname: capabilities.environment.hostname(),
                    message: `publishing the merged database failed: ${error instanceof Error ? error.message : String(error)}`,
                },
            ]);
        }
    }
    if (mergeFailure !== null) {
        throw mergeFailure;
    }
}

module.exports = {
    publishDatabase,
    publishMergedDatabase,
};
