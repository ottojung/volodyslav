/**
 * Find this device's own latest checkpoint.
 *
 * A device commits its rendered database to its own branch of the local checkpoint
 * repository, and a synchronization pushes that branch. A checkpoint which could not be
 * pushed exists only in the local repository, so the remote branch alone may be older
 * than what this device saved. The local commit is the latest one when it contains the
 * remote branch, or when the remote answers that it holds no such branch. A local
 * repository which is missing, unreadable, behind or diverged gives way to the remote.
 */

const path = require('path');
const { defaultBranch } = require('../../../gitstore');

/** Where a checkpoint keeps the rendered database, relative to its root. */
const RENDERED_REPLICA = 'rendered/r';

/**
 * @typedef {object} OwnCheckpointCapabilities
 * @property {import('../../../subprocess/command').Command} git
 * @property {import('../../../environment').Environment} environment
 * @property {import('../../../filesystem/creator').FileCreator} creator
 * @property {import('../../../filesystem/deleter').FileDeleter} deleter
 */

/**
 * Whether the local repository's own branch holds a rendered database and contains
 * `remoteCommit`, the commit of the remote branch (empty when the remote has none).
 *
 * @param {OwnCheckpointCapabilities} capabilities
 * @param {string} gitDirectory
 * @param {string} branch
 * @param {string} remoteCommit
 * @returns {Promise<boolean>}
 */
async function isLocalLatest(capabilities, gitDirectory, branch, remoteCommit) {
    const git = (/** @type {Array<string>} */ ...args) =>
        capabilities.git.call('-c', 'safe.directory=*', '--git-dir', gitDirectory, ...args);
    try {
        await git('cat-file', '-e', `refs/heads/${branch}:${RENDERED_REPLICA}/global/version`);
        if (remoteCommit !== '') {
            await git('merge-base', '--is-ancestor', remoteCommit, 'refs/heads/' + branch);
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Run a callback on a temporary clone of this device's own latest checkpoint, or on
 * `null` when the device definitely has none. The clone's work tree is not checked out.
 *
 * A remote which cannot be asked is an error, never an absence.
 *
 * @template T
 * @param {OwnCheckpointCapabilities} capabilities
 * @param {string} localRepository - The local checkpoint repository.
 * @param {(clone: string | null) => Promise<T>} callback
 * @returns {Promise<T>}
 */
async function withOwnLatestCheckpoint(capabilities, localRepository, callback) {
    const remote = capabilities.environment.generatorsRepository();
    const branch = defaultBranch(capabilities);
    // Do not collapse a failed ls-remote into definite absence.
    const answer = await capabilities.git.call(
        '-c', 'safe.directory=*', 'ls-remote', '--heads', '--', remote, 'refs/heads/' + branch
    );
    const remoteCommit = answer.stdout.trim().split(/\s/)[0] ?? '';
    const local = await isLocalLatest(
        capabilities, path.join(localRepository, '.git'), branch, remoteCommit
    );
    if (!local && remoteCommit === '') {
        return await callback(null);
    }
    // The clone fixes one immutable cut even if the branch advances meanwhile.
    const clone = await capabilities.creator.createTemporaryDirectory();
    const cloneFrom = async (/** @type {string} */ source) => {
        await capabilities.git.call(
            '-c', 'safe.directory=*', 'clone', '--quiet', '--no-local', '--no-checkout', '--depth', '1',
            '--single-branch', '--branch', branch, '--', source, clone
        );
    };
    try {
        try {
            await cloneFrom(local ? localRepository : remote);
        } catch (error) {
            // A damaged local repository; the remote still has what was pushed. Git
            // leaves the target directory empty when a clone fails.
            if (!local || remoteCommit === '') {
                throw error;
            }
            await cloneFrom(remote);
        }
        return await callback(clone);
    } finally {
        await capabilities.deleter.deleteDirectory(clone);
    }
}

module.exports = {
    RENDERED_REPLICA,
    withOwnLatestCheckpoint,
};
