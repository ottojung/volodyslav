/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check. `incremental-graph-journal-reset.md` §Preconditions:
 * "An installation with no local database/writer identity uses the absent-state
 * restoration lifecycle in database-lifecycle.md; resetTo() does not invent a
 * local writer identity for an absent receiver." `database-lifecycle.md` §10: "A
 * completely absent installation does not use reset." §14 lists "independently
 * cloning one writer identity into multiple live writers" as unsupported.
 *
 * `importResetSnapshotIntoDatabase` (database/synchronize_reset_snapshot.js) runs
 * the row-adoption path when the live database did not exist, and keeps the
 * snapshot's fingerprint. With `resetToHostname` naming ANOTHER host's branch, the
 * absent installation therefore starts authoring under that live host's writer
 * identity, without the InstallationRecoverySource / continuation-safety decision
 * of §4. reset_writer_identity_countertest.test.js pins the adoption for the own
 * hostname; this probe uses a foreign hostname and expects refusal.
 */
const path = require("path");
const {
    synchronizeNoLock,
    getRootDatabase,
    DATABASE_SUBPATH,
    keyToRelativePath,
} = require("../src/generators/incremental_graph/database");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubDatetime, stubLogger } = require("./stubs");
jest.setTimeout(30000);

const SNAPSHOT_FINGERPRINT = "otherhostwriteridentity";
const SNAPSHOT_NODE_ID = "1-otherhostwriteridentity";
const SNAPSHOT_SEMANTIC_KEY = '{"head":"event","args":["countertest"]}';

/**
 * @returns {object}
 */
function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    return capabilities;
}

/**
 * @param {string} key
 * @returns {string}
 */
function renderedKeyPath(key) {
    return keyToRelativePath(key).replace(/^[xy]\//, 'r/');
}

/**
 * Seeds the remote branch with a fully initialized rendered snapshot whose
 * replica fingerprint is SNAPSHOT_FINGERPRINT.
 * @param {object} capabilities
 * @returns {Promise<void>}
 */
async function seedInitializedSnapshot(capabilities) {
    const branch = "other-host-main";
    const remotePath = capabilities.environment.generatorsRepository();
    const workTree = await capabilities.creator.createTemporaryDirectory();
    const files = [
        { path: renderedKeyPath(`!x!!values!${SNAPSHOT_NODE_ID}`), content: JSON.stringify("from-snapshot") },
        { path: renderedKeyPath(`!x!!freshness!${SNAPSHOT_NODE_ID}`), content: JSON.stringify('potentially-outdated') },
        { path: renderedKeyPath(`!x!!timestamps!${SNAPSHOT_NODE_ID}`), content: JSON.stringify({ createdAt: '2024-01-01T00:00:00.000Z', modifiedAt: '2024-01-01T00:00:00.000Z' }) },
        { path: 'r/global/version', content: JSON.stringify('snapshot-version') },
        { path: 'r/global/graph_scheme', content: JSON.stringify(JSON.stringify({ format: 1, nodes: [{ head: 'event', arity: 1, inputTemplates: [] }] })) },
        { path: 'r/global/identifiers_keys_map', content: JSON.stringify([[SNAPSHOT_NODE_ID, SNAPSHOT_SEMANTIC_KEY]]) },
        { path: 'r/global/last_node_index', content: JSON.stringify(0) },
        { path: 'r/global/fingerprint', content: JSON.stringify(SNAPSHOT_FINGERPRINT) },
    ];
    try {
        await capabilities.git.call("init", "--bare", "--", remotePath);
        await capabilities.git.call("init", "--initial-branch", branch, "--", workTree);
        for (const file of files) {
            const created = await capabilities.creator.createFile(
                path.join(workTree, DATABASE_SUBPATH, file.path)
            );
            await capabilities.writer.writeFile(created, file.content);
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
            "seed rendered snapshot"
        );
        await capabilities.git.call("-C", workTree, "remote", "add", "origin", "--", remotePath);
        await capabilities.git.call("-C", workTree, "push", "origin", branch);
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

describe("Journal spec: absent installation reset to another host", () => {
    test.failing("does not adopt another live installation's DatabaseFingerprint", async () => {
        const capabilities = getTestCapabilities();
        expect(capabilities.environment.hostname()).toBe("test-host");
        await seedInitializedSnapshot(capabilities);

        let failed = false;
        try {
            await synchronizeNoLock(capabilities, { resetToHostname: "other-host" });
        } catch {
            failed = true;
        }
        if (failed) {
            return;
        }
        const reopened = await getRootDatabase(capabilities);
        try {
            expect(reopened.getFingerprint()).not.toBe(SNAPSHOT_FINGERPRINT);
        } finally {
            await reopened.close();
        }
    });
});
