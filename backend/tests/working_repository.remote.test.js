const path = require("path");
const workingRepository = require("../src/gitstore/working_repository");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubEnvironment,
    stubLogger,
    stubDatetime,
    stubEventLogRepository,
} = require("./stubs");
const defaultBranch = require("../src/gitstore/default_branch");
const { checkpointSession } = require("../src/gitstore/checkpoint");
jest.setTimeout(30000);


function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

describe("working_repository", () => {
    test("synchronize updates remote repository with local changes", async () => {
        const capabilities = getTestCapabilities();
        const branch = defaultBranch(capabilities);
        await capabilities.logger.setup(capabilities);
        const localRepoPath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            ".git"
        );

        // Set up a real git repo to clone from
        await stubEventLogRepository(capabilities);

        // Execute synchronize
        await workingRepository.synchronize(capabilities, "working-git-repository", { url: capabilities.environment.eventLogRepository() });

        // Modify the local repository
        const newFilePath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            "new-file.txt"
        );
        const newFile = await capabilities.creator.createFile(newFilePath);
        await capabilities.writer.writeFile(newFile, "new content");
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "add",
            "new-file.txt"
        );
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "-m",
            "Add new file"
        );
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "push",
            "origin"
        );

        // Verify the remote repository contains the new file
        const remoteRepoPath = capabilities.environment.eventLogRepository();

        // Clone the bare remote repository as a non-bare repository
        const clonedRepoPath =
            await capabilities.creator.createTemporaryDirectory();
        await capabilities.git.call(
            "clone",
            `--branch=${branch}`,
            remoteRepoPath,
            clonedRepoPath
        );

        // Verify the new file exists in the cloned repository's working tree
        const clonedFilePath = path.join(clonedRepoPath, "new-file.txt");
        const clonedFileExists =
            (await capabilities.checker.fileExists(clonedFilePath)) !== null;

        expect(clonedFileExists).toBe(true);
    });

    test("synchronize does not overwrite existing repository", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);
        const localRepoPath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            ".git"
        );

        // Set up a real git repo to clone from
        await stubEventLogRepository(capabilities);

        // Execute synchronize to create the repository
        await workingRepository.synchronize(capabilities, "working-git-repository", { url: capabilities.environment.eventLogRepository() });

        // Modify the local repository
        const newFilePath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            "existing-file.txt"
        );
        const existingFile = await capabilities.creator.createFile(newFilePath);
        await capabilities.writer.writeFile(existingFile, "existing content");
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "add",
            "existing-file.txt"
        );
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "-m",
            "Add existing file"
        );

        // Execute synchronize again
        await workingRepository.synchronize(capabilities, "working-git-repository", { url: capabilities.environment.eventLogRepository() });

        // Verify the existing file is not overwritten
        const existingFileContent = await capabilities.reader.readFileAsText(
            newFilePath
        );
        expect(existingFileContent).toBe("existing content");
    });

    test("push changes to remote repository", async () => {
        const capabilities = getTestCapabilities();
        const branch = defaultBranch(capabilities);
        await capabilities.logger.setup(capabilities);
        const localRepoPath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            ".git"
        );

        // Set up a real git repo to clone from
        await stubEventLogRepository(capabilities);

        // Execute synchronize
        await workingRepository.synchronize(capabilities, "working-git-repository", { url: capabilities.environment.eventLogRepository() });

        // Modify the local repository
        const newFilePath = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository",
            "pushed-file.txt"
        );
        const pushedFile = await capabilities.creator.createFile(newFilePath);
        await capabilities.writer.writeFile(pushedFile, "pushed content");
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "add",
            "pushed-file.txt"
        );
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "-c",
            "user.name=volodyslav",
            "-c",
            "user.email=volodyslav",
            "commit",
            "-m",
            "Add pushed file"
        );
        await capabilities.git.call(
            "-C",
            path.dirname(localRepoPath),
            "push",
            "origin"
        );

        // Clone the remote repository to verify the pushed changes
        const remoteRepoPath = capabilities.environment.eventLogRepository();
        const clonedRepoPath =
            await capabilities.creator.createTemporaryDirectory();
        await capabilities.git.call(
            "clone",
            `--branch=${branch}`,
            remoteRepoPath,
            clonedRepoPath
        );

        // Verify the pushed file exists in the cloned repository
        const clonedFilePath = path.join(clonedRepoPath, "pushed-file.txt");
        const clonedFileExists =
            (await capabilities.checker.fileExists(clonedFilePath)) !== null;

        expect(clonedFileExists).toBe(true);

        // Verify the content of the pushed file
        const clonedFileContent = await capabilities.reader.readFileAsText(
            clonedFilePath
        );
        expect(clonedFileContent).toBe("pushed content");
    });

    test("synchronize succeeds when local repo exists but has no origin configured", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);

        // Set up a remote repository (bare repo, accepts pushes without configuration)
        await stubEventLogRepository(capabilities);
        const remoteRepoPath = capabilities.environment.eventLogRepository();

        // Create a local repository WITHOUT origin by using the "empty" initial state
        // path (this is what initializeEmptyRepository does — no remote is configured)
        await workingRepository.getRepository(capabilities, "working-git-repository", "empty");

        const localWorkDir = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository"
        );

        // Confirm origin is NOT configured before synchronize
        const hasOriginBefore = await capabilities.git.call(
            "-C", localWorkDir, "-c", "safe.directory=*",
            "remote", "get-url", "origin"
        ).then(() => true).catch(() => false);
        expect(hasOriginBefore).toBe(false);

        // synchronize should not throw even though origin is absent
        await expect(
            workingRepository.synchronize(
                capabilities,
                "working-git-repository",
                { url: remoteRepoPath }
            )
        ).resolves.not.toThrow();

        // After synchronize, origin must be configured in the local repo
        const hasOriginAfter = await capabilities.git.call(
            "-C", localWorkDir, "-c", "safe.directory=*",
            "remote", "get-url", "origin"
        ).then(() => true).catch(() => false);
        expect(hasOriginAfter).toBe(true);

        // The local repository held no files, so the remote branch keeps its own and
        // becomes the local one.
        const commitOf = async (/** @type {string} */ directory, /** @type {string} */ ref) =>
            (await capabilities.git.call("-C", directory, "-c", "safe.directory=*", "rev-parse", ref)).stdout.trim();
        expect(await commitOf(localWorkDir, "HEAD")).toBe(await commitOf(remoteRepoPath, `refs/heads/${defaultBranch(capabilities)}`));
    });

    test("a local snapshot taken before the repository was connected is published on top of the remote branch", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);
        await stubEventLogRepository(capabilities);
        const remoteRepoPath = capabilities.environment.eventLogRepository();
        const remoteRef = `refs/heads/${defaultBranch(capabilities)}`;
        const git = async (/** @type {string[]} */ ...args) => (await capabilities.git.call("-c", "safe.directory=*", ...args)).stdout.trim();
        const remoteBefore = await git("-C", remoteRepoPath, "rev-parse", remoteRef);

        await checkpointSession(capabilities, "working-git-repository", "empty", async ({ workDir, commit }) => {
            const file = await capabilities.creator.createFile(path.join(workDir, "snapshot.txt"));
            await capabilities.writer.writeFile(file, "local snapshot");
            await commit("local snapshot");
        });
        for (let round = 0; round < 2; round += 1) {
            await workingRepository.synchronize(capabilities, "working-git-repository", { url: remoteRepoPath });
            // The remote holds the local files, and everything it held before is an ancestor.
            expect(await git("-C", remoteRepoPath, "ls-tree", "--name-only", remoteRef)).toBe("snapshot.txt");
            await git("-C", remoteRepoPath, "merge-base", "--is-ancestor", remoteBefore, remoteRef);
        }
    });

    test("setting up a repository whose branch the remote lacks waits for the first push to create it", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);
        const remoteRepoPath = capabilities.environment.eventLogRepository();
        await capabilities.git.call("init", "--bare", "--", remoteRepoPath);
        const heads = async () => (await capabilities.git.call("ls-remote", "--heads", "--", remoteRepoPath)).stdout.trim();

        await workingRepository.synchronize(capabilities, "working-git-repository", { url: remoteRepoPath });
        expect(await heads()).toBe("");

        await workingRepository.synchronize(capabilities, "working-git-repository", { url: remoteRepoPath });
        expect(await heads()).toContain(`refs/heads/${defaultBranch(capabilities)}`);
    });

    test("an unreachable remote is not taken for a remote without this host's branch", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);

        const error = await workingRepository.synchronize(
            capabilities,
            "working-git-repository",
            { url: path.join(capabilities.environment.workingDirectory(), "no-such-remote") }
        ).catch((/** @type {unknown} */ caught) => caught);

        expect(workingRepository.isWorkingRepositoryError(error)).toBe(true);
        expect(await capabilities.checker.directoryExists(
            path.join(capabilities.environment.workingDirectory(), "working-git-repository")
        )).toBeNull();
    });


    test("another host's branch can be read when only the target branch exists in remote", async () => {
        const capabilities = getTestCapabilities();
        await capabilities.logger.setup(capabilities);

        // Set up a remote repo that has ONLY `alice-main` — no `test-host-main`
        const remoteRepoPath = capabilities.environment.eventLogRepository();
        await capabilities.git.call("init", "--bare", "--", remoteRepoPath);

        const workTree = await capabilities.creator.createTemporaryDirectory();
        await capabilities.git.call("init", "--initial-branch", "alice-main", "--", workTree);
        const testFile = path.join(workTree, "test.txt");
        const testFileObj = await capabilities.creator.createFile(testFile);
        await capabilities.writer.writeFile(testFileObj, "alice content");
        await capabilities.git.call("-C", workTree, "add", "--all");
        await capabilities.git.call(
            "-C", workTree,
            "-c", "user.name=alice",
            "-c", "user.email=alice",
            "commit", "-m", "Alice initial"
        );
        await capabilities.git.call("-C", workTree, "remote", "add", "origin", "--", remoteRepoPath);
        await capabilities.git.call("-C", workTree, "push", "origin", "alice-main");
        await capabilities.deleter.deleteDirectory(workTree);

        // Read alice's branch from a fresh (non-existent) local repo
        const commit = await workingRepository.fetchHostCommit(
            capabilities,
            "working-git-repository",
            { url: remoteRepoPath },
            "alice"
        );

        const localWorkDir = path.join(
            capabilities.environment.workingDirectory(),
            "working-git-repository"
        );
        const { stdout } = await capabilities.git.call("-C", localWorkDir, "show", `${commit}:test.txt`);
        expect(stdout).toBe("alice content");
        // Reading creates no branch for this host on the remote.
        const heads = await capabilities.git.call("ls-remote", "--heads", "--", remoteRepoPath);
        expect(heads.stdout.trim().split("\n")).toHaveLength(1);
    });

});
