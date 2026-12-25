/**
 * Bring this host's branch in the local repository up to the one on the remote.
 */

const { isProcessFailedError } = require("../subprocess");
const defaultBranch = require("./default_branch");
const { configureRemoteForAllBranches, ensureCurrentBranch } = require("./branch_setup");

/** @typedef {import('../subprocess/command').Command} Command */
/** @typedef {import('../environment').Environment} Environment */

/**
 * @typedef {object} Capabilities
 * @property {Command} git - A command instance for Git operations.
 * @property {Environment} environment - Environment access including hostname.
 */

/**
 * Determine whether a ProcessFailedError carries exit code 1, with which git answers
 * a question rather than reporting a failure: `git diff --exit-code` found differences,
 * or `git merge-base` found no common ancestor.
 * @param {unknown} error
 * @returns {boolean}
 */
function isExitCodeOneError(error) {
    return (
        isProcessFailedError(error) &&
        error.originalError !== undefined &&
        typeof error.originalError === 'object' &&
        error.originalError !== null &&
        'code' in error.originalError &&
        error.originalError.code === 1
    );
}

/**
 * This host's branch and the local repository each hold commits the other lacks.
 */
class DivergedBranchError extends Error {
    /**
     * @param {string} workDirectory
     * @param {string} branch
     */
    constructor(workDirectory, branch) {
        super(
            `The local repository ${workDirectory} and the branch ${branch} on the remote ` +
            "each hold something the other lacks, so neither was changed. This happens when " +
            "an older copy of this device's directory was put back and used, or when two " +
            "devices have the same name. For an older copy, stop the server, move that " +
            "repository and the live database next to it away and start the server: it goes " +
            "on from the remote. Entries added after the older copy was put back exist only " +
            "in what you moved away."
        );
        this.name = "DivergedBranchError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is DivergedBranchError}
 */
function isDivergedBranchError(object) {
    return object instanceof DivergedBranchError;
}

/**
 * The caller refused to place its snapshot on top of the remote branch, with `cause`.
 */
class SnapshotRefusedError extends Error {
    /** @param {unknown} cause */
    constructor(cause) {
        super(String(cause));
        this.name = "SnapshotRefusedError";
        this.cause = cause;
    }
}

/**
 * @param {unknown} object
 * @returns {object is SnapshotRefusedError}
 */
function isSnapshotRefusedError(object) {
    return object instanceof SnapshotRefusedError;
}

/**
 * Whether the checked out branch and `ref` have a common ancestor.
 * @param {Capabilities} capabilities
 * @param {string} workDirectory
 * @param {string} ref
 * @returns {Promise<boolean>}
 */
async function sharesHistoryWith(capabilities, workDirectory, ref) {
    try {
        await capabilities.git.call(
            "-C", workDirectory, "-c", "safe.directory=*",
            "merge-base", "HEAD", ref
        );
        return true;
    } catch (error) {
        if (isExitCodeOneError(error)) {
            return false;
        }
        throw error;
    }
}

/**
 * Whether the checked out branch and `ref` each hold commits the other lacks.
 * @param {Capabilities} capabilities
 * @param {string} workDirectory
 * @param {string} ref
 * @returns {Promise<boolean>}
 */
async function hasDiverged(capabilities, workDirectory, ref) {
    const { stdout } = await capabilities.git.call(
        "-C", workDirectory, "-c", "safe.directory=*",
        "rev-list", "--left-right", "--count", `HEAD...${ref}`
    );
    const [ahead, behind] = stdout.trim().split(/\s+/);
    return ahead !== "0" && behind !== "0";
}

/**
 * Whether the checked out branch was begun in this repository, by its own first commit,
 * rather than by a clone. A shallow clone also has commits without a known parent, but
 * the commit object of each still names one.
 * @param {Capabilities} capabilities
 * @param {string} workDirectory
 * @returns {Promise<boolean>}
 */
async function beganLocally(capabilities, workDirectory) {
    const { stdout } = await capabilities.git.call(
        "-C", workDirectory, "-c", "safe.directory=*",
        "rev-list", "--max-parents=0", "HEAD"
    );
    for (const root of stdout.split("\n").map(line => line.trim()).filter(line => line !== "")) {
        const commitObject = await capabilities.git.call(
            "-C", workDirectory, "-c", "safe.directory=*",
            "cat-file", "commit", root
        );
        const [header] = commitObject.stdout.split("\n\n");
        if (header === undefined || header.split("\n").some(line => line.startsWith("parent "))) {
            return false;
        }
    }
    return true;
}

/**
 * Whether the checked out commit holds any file.
 * @param {Capabilities} capabilities
 * @param {string} workDirectory
 * @returns {Promise<boolean>}
 */
async function headHoldsFiles(capabilities, workDirectory) {
    const { stdout } = await capabilities.git.call(
        "-C", workDirectory, "-c", "safe.directory=*",
        "ls-tree", "--name-only", "HEAD"
    );
    return stdout.trim() !== "";
}

/**
 * Pull this host's branch from the remote repository.
 *
 * The local branch is fast-forwarded to the remote one. A local branch which was begun
 * in this repository and shares no history with the remote one is a snapshot of this
 * host's current state taken before the repository was connected to the remote: it is
 * placed on top of the remote branch, keeping its files and both histories, so that an
 * ordinary push publishes it. When such a branch holds no files there is no snapshot to
 * keep, and it becomes the remote branch. Every other divergence is a
 * `DivergedBranchError`.
 *
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} workDirectory - The repository directory to pull from
 * @param {(ref: string) => Promise<void>} [checkSnapshot] - Called with the remote branch
 *   before the local snapshot is placed on top of it. It throws when the snapshot must not
 *   replace what the branch holds, and then nothing is changed.
 * @returns {Promise<void>}
 * @throws {SnapshotRefusedError} With what `checkSnapshot` threw as its cause.
 */
async function pull(capabilities, workDirectory, checkSnapshot) {
    const branch = defaultBranch(capabilities);
    await configureRemoteForAllBranches(capabilities, workDirectory);
    await capabilities.git.call(
        "-C",
        workDirectory,
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "fetch",
        "--quiet",
        "origin"
    );
    if (!(await ensureCurrentBranch(capabilities, workDirectory))) {
        return;
    }
    if (
        !(await sharesHistoryWith(capabilities, workDirectory, `origin/${branch}`)) &&
        (await beganLocally(capabilities, workDirectory))
    ) {
        if (!(await headHoldsFiles(capabilities, workDirectory))) {
            await capabilities.git.call(
                "-C", workDirectory, "-c", "safe.directory=*",
                "checkout", "--quiet", "-B", branch, `origin/${branch}`
            );
            return;
        }
        if (checkSnapshot !== undefined) {
            await checkSnapshot(`origin/${branch}`).catch((error) => {
                throw new SnapshotRefusedError(error);
            });
        }
        await capabilities.git.call(
            "-C",
            workDirectory,
            "-c",
            "safe.directory=*",
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "merge",
            "--quiet",
            "--strategy=ours",
            "--allow-unrelated-histories",
            "--message",
            `Continue origin/${branch} from the local snapshot`,
            `origin/${branch}`
        );
        return;
    }
    if (await hasDiverged(capabilities, workDirectory, `origin/${branch}`)) {
        throw new DivergedBranchError(workDirectory, branch);
    }
    // Merge the already-fetched remote ref rather than calling git-pull,
    // which would perform a redundant second fetch.
    await capabilities.git.call(
        "-C",
        workDirectory,
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "merge",
        "--quiet",
        "--no-edit",
        "--ff-only",
        `origin/${branch}`
    );
}

module.exports = {
    isDivergedBranchError,
    isExitCodeOneError,
    isSnapshotRefusedError,
    pull,
};
