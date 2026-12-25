const path = require("path");
const workingRepository = require("../src/gitstore/working_repository");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubEnvironment,
    stubLogger,
    stubDatetime,
} = require("./stubs");
const defaultBranch = require("../src/gitstore/default_branch");
jest.setTimeout(30000);


function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/**
 * @param {ReturnType<typeof getTestCapabilities>} capabilities
 * @param {string} branch
 * @param {Array<[string, string]>} files
 * @returns {Promise<void>}
 */
async function pushBranch(capabilities, branch, files) {
    const remotePath = capabilities.environment.eventLogRepository();
    const workTree = await capabilities.creator.createTemporaryDirectory();

    try {
        await capabilities.git.call("init", "--initial-branch", branch, "--", workTree);
        for (const [name, content] of files) {
            const file = await capabilities.creator.createFile(path.join(workTree, name));
            await capabilities.writer.writeFile(file, content);
        }
        await capabilities.git.call("-C", workTree, "add", "--all");
        await capabilities.git.call(
            "-C",
            workTree,
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "-m",
            `Commit ${branch}`
        );
        await capabilities.git.call("-C", workTree, "remote", "add", "origin", "--", remotePath);
        await capabilities.git.call("-C", workTree, "push", "origin", branch);
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

describe("working_repository reset semantics", () => {
    test("reading another host's branch moves neither this host's local nor its remote branch", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);

        const remoteRepoPath = capabilities.environment.eventLogRepository();
        const currentBranch = defaultBranch(capabilities);
        await capabilities.git.call("init", "--bare", "--", remoteRepoPath);
        await pushBranch(capabilities, currentBranch, [["current.txt", "current host"]]);
        await pushBranch(capabilities, "alice-main", [["alice.txt", "alice host"]]);
        const remoteCommit = async (/** @type {string} */ branch) => (await capabilities.git.call(
            "-C", remoteRepoPath, "-c", "safe.directory=*", "rev-parse", `refs/heads/${branch}`
        )).stdout.trim();
        const currentBranchHead = await remoteCommit(currentBranch);

        const commit = await workingRepository.fetchHostCommit(
            capabilities,
            "working-git-repository",
            { url: remoteRepoPath },
            "alice"
        );
        expect(commit).toBe(await remoteCommit("alice-main"));

        // An ordinary synchronization afterwards publishes nothing of the other host.
        await workingRepository.synchronize(
            capabilities,
            "working-git-repository",
            { url: remoteRepoPath }
        );
        expect(await remoteCommit(currentBranch)).toBe(currentBranchHead);
        const workDir = path.join(capabilities.environment.workingDirectory(), "working-git-repository");
        expect((await capabilities.git.call("-C", workDir, "rev-parse", "HEAD")).stdout.trim()).toBe(currentBranchHead);
        expect(await capabilities.checker.fileExists(path.join(workDir, "current.txt"))).not.toBeNull();
        expect(await capabilities.checker.fileExists(path.join(workDir, "alice.txt"))).toBeNull();
    });

    test("a host without a branch on the remote is an error", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);

        const remoteRepoPath = capabilities.environment.eventLogRepository();
        await capabilities.git.call("init", "--bare", "--", remoteRepoPath);
        await pushBranch(capabilities, defaultBranch(capabilities), [["current.txt", "current host"]]);

        const error = await workingRepository.fetchHostCommit(
            capabilities,
            "working-git-repository",
            { url: remoteRepoPath },
            "nobody"
        ).catch((/** @type {unknown} */ caught) => caught);
        expect(workingRepository.isWorkingRepositoryError(error)).toBe(true);
        expect(error.message).toContain("nobody");
    });
});
