const { isProcessFailedError, isCommandUnavailable } = require("../subprocess");
const { git } = require("../executables");
const defaultBranch = require("./default_branch");
const { configureRemoteForAllBranches, ensureCurrentBranch } = require("./branch_setup");
const { mergeRemoteHostBranches, MergeHostBranchesError, isMergeHostBranchesError } = require("./merge_host_branches");

/** @typedef {import('../subprocess/command').Command} Command */
/** @typedef {import('../environment').Environment} Environment */

/**
 * @typedef {object} Capabilities
 * @property {Command} git - A command instance for Git operations.
 * @property {Environment} environment - Environment access including hostname.
 */

class GitUnavailable extends Error {
    constructor() {
        super(
            "Git operations unavailable. Git executable not found in $PATH. Please ensure that Git is installed and available in your $PATH."
        );
    }
}

class PushError extends Error {
    /**
     * @param {string} message - Error message
     * @param {string} workDirectory - The directory where push failed
     * @param {Error|null} cause - Underlying cause of the error
     */
    constructor(message, workDirectory, cause = null) {
        super(message);
        this.name = "PushError";
        this.workDirectory = workDirectory;
        this.cause = cause;
    }
}

/** @param {unknown} object @returns {object is PushError} */
function isPushError(object) {
    return object instanceof PushError;
}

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
 * Run git diff --cached --quiet --exit-code to determine whether there are
 * staged changes.  Repository-selection arguments such as -C, --git-dir,
 * --work-tree, etc. are passed before the git subcommand.
 * @param {Capabilities} capabilities
 * @param {string[]} repositoryArgs
 * @returns {Promise<boolean>}
 */
async function hasStagedChanges(capabilities, repositoryArgs) {
    try {
        await capabilities.git.call(
            ...repositoryArgs,
            "diff",
            "--cached",
            "--quiet",
            "--exit-code",
            "--"
        );
        return false;
    } catch (error) {
        if (isExitCodeOneError(error)) {
            return true;
        }
        throw error;
    }
}

/** @returns {Promise<void>} */
async function ensureGitAvailable() {
    try {
        await git.ensureAvailable();
    } catch (error) {
        if (isCommandUnavailable(error)) {
            throw new GitUnavailable();
        }
        throw error;
    }
}

/**
 * Commit staged changes with a message.
 * Does nothing if the working tree is clean (no changes to commit).
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} git_directory - The `.git` directory
 * @param {string} work_directory - The repository directory, where the actual files are
 * @param {string} message - The commit message
 * @returns {Promise<void>}
 */
async function commit(capabilities, git_directory, work_directory, message) {
    // First add all files (including new untracked files) to the staging area
    await capabilities.git.call(
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "--git-dir",
        git_directory,
        "--work-tree",
        work_directory,
        "add",
        "--all"
    );

    if (!(await hasStagedChanges(capabilities, [
        "-c", "safe.directory=*",
        "--git-dir", git_directory,
        "--work-tree", work_directory,
    ]))) {
        return;
    }

    await capabilities.git.call(
        "-c", "safe.directory=*",
        "-c", "user.name=volodyslav",
        "-c", "user.email=volodyslav",
        "--git-dir", git_directory,
        "--work-tree", work_directory,
        "commit",
        "--quiet",
        "--message", message,
    );
}

/**
 * Make the repository pushable by setting up the necessary configuration.
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} workDirectory - The repository directory to make pushable
 * @returns {Promise<void>}
 */
async function makePushable(capabilities, workDirectory) {
    await capabilities.git.call(
        "-C",
        workDirectory,
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "config",
        "receive.denyCurrentBranch",
        "ignore"
    );
}

/**
 * Clone latest changes from the remote repository.
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} remote_uri - The repository path to pull from (can be a remote URI or local path)
 * @param {string} work_directory - The repository directory to pull to
 * @returns {Promise<void>}
 */
async function clone(capabilities, remote_uri, work_directory) {
    const branch = defaultBranch(capabilities);
    await capabilities.git.call(
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "clone",
        "--quiet",
        "--depth=1",
        "--no-single-branch",
        `--branch=${branch}`,
        "--",
        remote_uri,
        work_directory
    );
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
 * keep, and it becomes the remote branch. Every other divergence is an error.
 *
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} workDirectory - The repository directory to pull from
 * @returns {Promise<void>}
 */
async function pull(capabilities, workDirectory) {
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

/**
 * @param {Capabilities} capabilities
 * @param {string} workDirectory
 * @returns {Promise<void>}
 */
async function push(capabilities, workDirectory) {
    const branch = defaultBranch(capabilities);
    try {
        await ensureCurrentBranch(capabilities, workDirectory);
        await capabilities.git.call(
            "-C",
            workDirectory,
            "-c",
            "safe.directory=*",
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "push",
            "--quiet",
            "-u",
            "origin",
            branch
        );
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new PushError(
            `Failed to push to remote repository: ${errorMessage}`,
            workDirectory,
            error instanceof Error ? error : null
        );
    }
}

/**
 * Initialize a new git repository.
 * @param {Capabilities} capabilities - The capabilities object containing the git command.
 * @param {string} workDirectory - The directory to initialize as a git repository
 * @returns {Promise<void>}
 */
async function init(capabilities, workDirectory) {
    const branch = defaultBranch(capabilities);
    await capabilities.git.call(
        "-C",
        workDirectory,
        "-c",
        "safe.directory=*",
        "-c",
        "user.name=volodyslav",
        "-c",
        "user.email=volodyslav",
        "init",
        "--quiet",
        "--template",
        "/proc/some/non/existant/path",
        "--initial-branch",
        branch
    );
}

module.exports = {
    ensureGitAvailable,
    commit,
    makePushable,
    clone,
    pull,
    mergeRemoteHostBranches,
    push,
    init,
    PushError,
    isPushError,
    MergeHostBranchesError,
    isMergeHostBranchesError,
};
