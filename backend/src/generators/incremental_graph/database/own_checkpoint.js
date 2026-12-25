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
const { DATABASE_SUBPATH } = require('./paths');

/** Where a checkpoint keeps the rendered database, relative to its root. */
const RENDERED_REPLICA = DATABASE_SUBPATH + '/r';

/**
 * @typedef {object} OwnCheckpointCapabilities
 * @property {import('../../../subprocess/command').Command} git
 * @property {import('../../../environment').Environment} environment
 * @property {import('../../../filesystem/creator').FileCreator} creator
 * @property {import('../../../filesystem/deleter').FileDeleter} deleter
 */

/**
 * Whether a commit holds a rendered database.
 *
 * @param {{git: import('../../../subprocess/command').Command}} capabilities
 * @param {string} gitDirectory
 * @param {string} commit
 * @returns {Promise<boolean>} `false` also when it cannot be read.
 */
async function holdsRenderedDatabase(capabilities, gitDirectory, commit) {
    try {
        await capabilities.git.call(
            '-c', 'safe.directory=*', '--git-dir', gitDirectory,
            'cat-file', '-e', `${commit}:${RENDERED_REPLICA}/global/version`
        );
        return true;
    } catch {
        return false;
    }
}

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
    if (!await holdsRenderedDatabase(capabilities, gitDirectory, 'refs/heads/' + branch)) {
        return false;
    }
    try {
        if (remoteCommit !== '') {
            await capabilities.git.call(
                '-c', 'safe.directory=*', '--git-dir', gitDirectory,
                'merge-base', '--is-ancestor', remoteCommit, 'refs/heads/' + branch
            );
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
 * @param {(clone: string | null, fromRemote: boolean) => Promise<T>} callback - `fromRemote`
 *   tells that the clone is of the remote branch, which the local repository, if there is
 *   one, does not hold or cannot read.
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
        return await callback(null, false);
    }
    // The clone fixes one immutable cut even if the branch advances meanwhile.
    const clone = await capabilities.creator.createTemporaryDirectory();
    const cloneFrom = async (/** @type {string} */ source) => {
        await capabilities.git.call(
            '-c', 'safe.directory=*', 'clone', '--quiet', '--no-local', '--no-checkout', '--depth', '1',
            '--single-branch', '--branch', branch, '--', source, clone
        );
    };
    let fromRemote = !local;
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
            fromRemote = true;
        }
        return await callback(clone, fromRemote);
    } finally {
        await capabilities.deleter.deleteDirectory(clone);
    }
}

/**
 * Rename a directory to a free name next to it, if it exists. It is never deleted,
 * because it can hold something that is nowhere else.
 *
 * @param {{
 *   checker: import('../../../filesystem/checker').FileChecker,
 *   mover: import('../../../filesystem/mover').FileMover,
 *   logger: import('../../../logger').Logger,
 * }} capabilities
 * @param {string} directory
 * @param {string} reason - What the log says about it.
 * @returns {Promise<void>}
 */
async function moveDirectoryAside(capabilities, directory, reason) {
    const { checker, mover, logger } = capabilities;
    if (await checker.directoryExists(directory) === null) {
        return;
    }
    let number = 1;
    while (await checker.directoryExists(`${directory}-old-${number}`) !== null) {
        number += 1;
    }
    const aside = `${directory}-old-${number}`;
    await mover.moveDirectory(directory, aside);
    logger.logWarning({ directory, aside }, reason);
}

/**
 * Move a local repository which does not hold this device's latest checkpoint aside.
 *
 * A device restored from the remote branch must not commit on top of the older or
 * diverged commits such a repository holds: its branch could never be pushed again.
 * Without a repository, the next synchronization clones the remote.
 *
 * @param {Parameters<typeof moveDirectoryAside>[0]} capabilities
 * @param {string} localRepository
 * @returns {Promise<void>}
 */
async function moveLocalRepositoryAside(capabilities, localRepository) {
    await moveDirectoryAside(
        capabilities,
        localRepository,
        "The local repository did not hold this host's latest checkpoint, which was restored " +
            "from the remote; the local repository was renamed"
    );
}

/**
 * Whether the checkpoint is another host's database, put on this host's branch.
 *
 * The pre-Journal release does that when a device is reset to another one: it commits
 * the other's database on the device's own branch, before it brings it into the live
 * database. Its commit message is the only thing which tells this commit from the
 * device's own checkpoints. This release never makes such a commit.
 *
 * @param {{git: import('../../../subprocess/command').Command}} capabilities
 * @param {string} clone
 * @param {string} ownBranch
 * @returns {Promise<boolean>}
 */
async function isAnotherHostsDatabase(capabilities, clone, ownBranch) {
    const { stdout } = await capabilities.git.call(
        '-C', clone, '-c', 'safe.directory=*', 'log', '-1', '--format=%s', 'HEAD'
    );
    const reset = /^Merge-like reset to origin\/(.+)$/.exec(stdout.trim());
    return reset !== null && reset[1] !== ownBranch;
}

module.exports = {
    RENDERED_REPLICA,
    holdsRenderedDatabase,
    isAnotherHostsDatabase,
    moveDirectoryAside,
    moveLocalRepositoryAside,
    withOwnLatestCheckpoint,
};
