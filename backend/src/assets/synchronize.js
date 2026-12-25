const { UNFINISHED_DIRECTORY } = require("../event").asset;

/** @typedef {import('../subprocess/command').Command} Command */
/** @typedef {import('../environment').Environment} Environment */
/** @typedef {import('../logger').Logger} Logger */

const { skryniaSync } = require("../generators");

/**
 * @typedef {object} Capabilities
 * @property {import('../filesystem/checker').FileChecker} checker - A file checker instance.
 * @property {Command} rsync - A command instance for rsync operations.
 * @property {Environment} environment - An environment instance.
 * @property {Logger} logger - A logger instance.
 */

class AssetsSynchronizationError extends Error {
    /**
     * @param {string} message
     * @param {unknown} cause
     */
    constructor(message, cause) {
        super(message);
        this.name = "AssetsSynchronizationError";
        this.cause = cause;
    }
}

/**
 * @param {unknown} object
 * @returns {object is AssetsSynchronizationError}
 */
function isAssetsSynchronizationError(object) {
    return object instanceof AssetsSynchronizationError;
}

/**
 * Ensures a path ends with exactly one trailing slash.
 * @param {string} p
 * @returns {string}
 */
function withTrailingSlash(p) {
    return p.replace(/\/+$/, "") + "/";
}

/**
 * Synchronizes the assets directory with the remote repository using rsync. Does
 * nothing on the Skrynia transport.
 * Performs a pull (remote → local) followed by a push (local → remote).
 *
 * An asset never changes once it is written, so a file which exists on both sides is
 * left alone on both, whatever it holds: a damaged copy cannot replace a good one.
 * Assets which are still being written are left out.
 *
 * The push is attempted even when the pull fails, so new files still reach the remote.
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function synchronize(capabilities) {
    if (await skryniaSync.isSkryniaTransportSelected(capabilities)) {
        // On vau.place every publish uploads the media (docs/specs/skrynia-media.md).
        return;
    }
    const local = withTrailingSlash(
        capabilities.environment.eventLogAssetsDirectory(),
    );
    const remote = withTrailingSlash(
        capabilities.environment.eventLogAssetsRepository(),
    );

    capabilities.logger.logInfo(
        { local, remote },
        "Synchronizing assets directory",
    );

    /**
     * @param {string} from
     * @param {string} to
     * @returns {Promise<{ stdout: string, stderr: string }>}
     */
    async function rsync(from, to) {
        return await capabilities.rsync.call(
            "--recursive",
            "--times",
            "--ignore-existing",
            `--exclude=/${UNFINISHED_DIRECTORY}/`,
            "--partial-dir=.rsync-partial",
            "--info=stats2",
            "--human-readable",
            "--",
            from,
            to,
        );
    }

    /** @type {AssetsSynchronizationError[]} */
    const errors = [];

    const pullResult = await rsync(remote, local).catch((error) => {
        errors.push(new AssetsSynchronizationError(`Failed to pull assets from remote: ${error}`, error));
    });
    const pushResult = await rsync(local, remote).catch((error) => {
        errors.push(new AssetsSynchronizationError(`Failed to push assets to remote: ${error}`, error));
    });

    const [first, second] = errors;
    if (first !== undefined && second !== undefined) {
        throw new AssetsSynchronizationError(`${first.message}; ${second.message}`, first.cause);
    }
    if (first !== undefined) {
        throw first;
    }

    capabilities.logger.logInfo(
        { pullResult, pushResult },
        "Assets directory synchronized successfully",
    );
}

module.exports = { synchronize, isAssetsSynchronizationError };
