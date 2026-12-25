/**
 * What a synchronization reports when it could not merge one host.
 */

const { defaultBranch } = require('../../../gitstore');
const { CHECKPOINT_WORKING_PATH, LIVE_DATABASE_WORKING_PATH } = require('./paths');

/**
 * How a device starts again as a new one, which gives up the writer identity it shares
 * with another copy of its database.
 *
 * @param {string} branch
 * @returns {string}
 */
function startAsNewDevice(branch) {
    return `stop the server, move the ${LIVE_DATABASE_WORKING_PATH} and ${CHECKPOINT_WORKING_PATH} ` +
        `directories away, rename the branch ${branch} of the generators repository so that its ` +
        'name no longer ends in -main, and start the server. The device then starts empty, as a new ' +
        'one, and a synchronization brings it what the other devices hold. Entries which only ' +
        'this device holds stay in what you moved away and in the renamed branch.';
}

/**
 * The error's message, with the way to go on when no later synchronization can succeed
 * without the user.
 *
 * @param {{environment: import('../../../environment').Environment}} capabilities
 * @param {unknown} error
 * @returns {string}
 */
function describeHostFailure(capabilities, error) {
    // Lazy require: the Journal barrel requires the database barrel.
    const { isJournalForkError, isJournalWriterBehindError } = require('../journal');
    if (isJournalWriterBehindError(error)) {
        return `${error.message} To go on, ${startAsNewDevice(defaultBranch(capabilities))}`;
    }
    if (isJournalForkError(error)) {
        return `${error.message} To go on, one of the devices which use a copy of that database ` +
            `must start as a new one. On that device, ${startAsNewDevice('<its host name>-main')}`;
    }
    return error instanceof Error ? error.message : String(error);
}

module.exports = {
    describeHostFailure,
};
