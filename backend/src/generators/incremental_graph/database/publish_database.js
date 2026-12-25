/**
 * Publishing the live database on this host's branch of the generators remote.
 *
 * This host's branch only ever receives checkpoints of this host's own database, and
 * every push is an ordinary one, so it can only add to the branch.
 */

const { workingRepository } = require('../../../gitstore');
const { checkpointDatabase, CHECKPOINT_WORKING_PATH } = require('./gitstore');

/** @typedef {import('./synchronize').Capabilities} Capabilities */
/** @typedef {import('./root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../gitstore/transaction_retry').RemoteLocation} RemoteLocation */

/**
 * Checkpoint the database and push this host's branch.
 *
 * Without a change since the last published checkpoint there is no commit and nothing to
 * push.
 *
 * @param {Capabilities} capabilities
 * @param {string} message - The git commit message.
 * @param {RootDatabase} rootDatabase - Open live database to render.
 * @param {RemoteLocation} remoteLocation
 * @returns {Promise<void>}
 * @throws {import('../../../gitstore/working_repository').WorkingRepositoryError} When the
 *   branch cannot be pushed.
 */
async function publishDatabase(capabilities, message, rootDatabase, remoteLocation) {
    await checkpointDatabase(capabilities, message, rootDatabase, remoteLocation);
    await workingRepository.synchronize(capabilities, CHECKPOINT_WORKING_PATH, remoteLocation);
}

module.exports = {
    publishDatabase,
};
