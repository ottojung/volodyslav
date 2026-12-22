/**
 * Journal spec check. A reset on an installation with no local database first gives
 * that installation its own new writer identity, then adopts the source's state:
 * `incremental-graph-journal-reset.md` §Preconditions and `database-lifecycle.md` §10.
 * It never adopts the source's DatabaseFingerprint, because two live installations
 * under one writer would author the same writer sequence numbers and node
 * identifiers for different things (§14, "independently cloning one writer identity
 * into multiple live writers").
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

describe("Journal spec: reset of an installation with no database", () => {
    test("gets its own identity, not another live installation's DatabaseFingerprint", async () => {
        const capabilities = getTestCapabilities();
        expect(capabilities.environment.hostname()).toBe("test-host");
        await seedInitializedSnapshot(capabilities);

        await synchronizeNoLock(capabilities, { resetToHostname: "other-host" });
        const reopened = await getRootDatabase(capabilities);
        try {
            expect(reopened.getFingerprint()).not.toBe(SNAPSHOT_FINGERPRINT);
            expect(reopened.getFingerprint()).toMatch(/^[a-z]{9,}$/);
            expect(reopened.getActiveIdentifierLookup().idToKey.has(SNAPSHOT_NODE_ID)).toBe(true);
        } finally {
            await reopened.close();
        }
    });
});

describe("Journal spec: an absent installation reset to a live peer keeps working with it", () => {
    const fs = require("fs");
    const os = require("os");
    const {
        createIncrementalGraph,
        isSourceSnapshotIncorporated,
        resetJournalReceiverToSnapshot,
        syncJournalReceiverFromHeld,
        syncJournalReceiverToSource,
    } = require("../src/generators/incremental_graph");
    const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
    const { verifyTargetReplica } = require("../src/generators/incremental_graph/migration_verification");
    const { GRAPH_SCHEME_KEY, parseGraphScheme } = require("../src/generators/incremental_graph/database");
    const { fromMinutes } = require("../src/datetime/duration");

    const OPTIONS = () => ({
        journalSync: syncJournalReceiverToSource,
        journalSourceIncorporated: isSourceSnapshotIncorporated,
        journalSyncFromHeld: syncJournalReceiverFromHeld,
    });
    const NODES = [
        { output: "leaf(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] }), isDeterministic: true, hasSideEffects: false },
        { output: "wrap(x)", inputs: ["leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }), isDeterministic: true, hasSideEffects: false },
    ];

    function hostCapabilities(hostname, remote) {
        const capabilities = getTestCapabilities();
        capabilities.environment.hostname = () => hostname;
        capabilities.environment.generatorsRepository = () => remote;
        return capabilities;
    }
    async function seedBranch(capabilities, remote, hostname) {
        const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "absent-reset-seed-"));
        const git = (...args) => capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
        try {
            await capabilities.git.call("init", "--quiet", "--initial-branch", hostname + "-main", "--", workTree);
            await git("commit", "--quiet", "--allow-empty", "-m", "seed");
            await git("remote", "add", "origin", "--", remote);
            await git("push", "--quiet", "origin", "HEAD:refs/heads/" + hostname + "-main");
        } finally {
            fs.rmSync(workTree, { recursive: true, force: true });
        }
    }
    async function withGraph(capabilities, fn) {
        const db = await getRootDatabase(capabilities);
        try { return await fn(await createIncrementalGraph(capabilities, db, NODES), db); } finally { await db.close(); }
    }
    async function sync(capabilities, extra = {}) {
        capabilities.datetime.advanceByDuration(fromMinutes(1));
        await synchronizeNoLock(capabilities, { ...OPTIONS(), ...extra });
    }
    async function replayCheck(capabilities) {
        const db = await getRootDatabase(capabilities);
        try {
            const author = makeJournalAuthor(db.getFingerprint());
            if (author instanceof Error) throw author;
            const graphScheme = parseGraphScheme(await db.getSchemaStorage().global.get(GRAPH_SCHEME_KEY));
            await verifyTargetReplica(db.getSchemaStorage(), db.getActiveIdentifierLookup(), graphScheme, author, "active");
        } finally {
            await db.close();
        }
    }

    const { isJournalDatabaseNotStartedError } = require("../src/generators/incremental_graph/database");
    function liveDirectoryOf(capabilities) {
        return path.join(capabilities.environment.workingDirectory(), "generators-leveldb");
    }

    test.each([
        ["no database at all", false],
        ["an empty database an earlier attempt left behind", true],
    ])("with %s, the reset waits for startup, then both installations author and synchronize without a fork", async (_label, leftover) => {
        const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "absent-reset-remote-")), "remote.git");
        const S = hostCapabilities("host-a", remote);
        const R = hostCapabilities("host-b", remote);
        R.datetime.advanceByDuration(fromMinutes(1));
        await S.git.call("init", "--bare", "--quiet", "--", remote);
        await seedBranch(S, remote, "host-a");

        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);
        const sourceFingerprint = await withGraph(S, async (_g, db) => db.getFingerprint());

        // R has no database (or only an empty one). A Journal reset does not stand in
        // for startup's absent-state decision, so it refuses and creates nothing.
        if (leftover) {
            const empty = await getRootDatabase(R);
            await empty.close();
        }
        const refused = await sync(R, { resetToHostname: "host-a", journalReset: resetJournalReceiverToSnapshot }).catch((e) => e);
        expect(isJournalDatabaseNotStartedError(refused)).toBe(true);
        expect(fs.existsSync(liveDirectoryOf(R))).toBe(leftover);

        // Startup on definite absence gives R its own new identity; the reset then runs.
        await withGraph(R, async () => undefined);
        await sync(R, { resetToHostname: "host-a", journalReset: resetJournalReceiverToSnapshot });
        const receiverFingerprint = await withGraph(R, async (_g, db) => db.getFingerprint());
        expect(receiverFingerprint).not.toBe(sourceFingerprint);
        expect((await withGraph(R, (g) => g.getValue("wrap", ["a"])))?.description).toBe("wrap leaf a");

        // Each now authors a different new node, then they exchange histories.
        await withGraph(S, (g) => g.pull("wrap", ["s"]));
        await withGraph(R, (g) => g.pull("wrap", ["r"]));
        await sync(S);
        await sync(R);
        await sync(S);

        for (const host of [S, R]) {
            await replayCheck(host);
            await withGraph(host, async (g) => {
                expect((await g.pull("wrap", ["s"])).description).toBe("wrap leaf s");
                expect((await g.pull("wrap", ["r"])).description).toBe("wrap leaf r");
            });
        }
    });

    test("a Journal synchronization of an installation with no database refuses and creates nothing", async () => {
        const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "absent-sync-remote-")), "remote.git");
        const S = hostCapabilities("host-a", remote);
        const R = hostCapabilities("host-b", remote);
        await S.git.call("init", "--bare", "--quiet", "--", remote);
        await seedBranch(S, remote, "host-a");
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);

        const refused = await sync(R).catch((e) => e);
        expect(isJournalDatabaseNotStartedError(refused)).toBe(true);
        expect(fs.existsSync(liveDirectoryOf(R))).toBe(false);

        // A directory an interrupted attempt left behind is refused too, before its
        // checkpoint is pushed: the remote gains no branch for it.
        const leftover = await getRootDatabase(R);
        await leftover.close();
        const refusedLeftover = await sync(R).catch((e) => e);
        expect(isJournalDatabaseNotStartedError(refusedLeftover)).toBe(true);
        const branches = await S.git.call("--git-dir", remote, "branch", "--list", "host-b-main");
        expect(String(branches.stdout ?? branches).trim()).toBe("");
    });

    test("a reset to a source at another version is refused and leaves the receiver as it was", async () => {
        const { isJournalVersionCompatibilityError } = require("../src/generators/incremental_graph/journal");
        const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "absent-reset-remote-")), "remote.git");
        const S = hostCapabilities("host-a", remote);
        const R = hostCapabilities("host-b", remote);
        await S.git.call("init", "--bare", "--quiet", "--", remote);
        await seedBranch(S, remote, "host-a");
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);

        // R runs another release, and has been started under it.
        const instantiate = R.checker.instantiate.bind(R.checker);
        const readFileAsText = R.reader.readFileAsText.bind(R.reader);
        R.checker.instantiate = async (p) => (String(p).endsWith("VERSION") ? { path: String(p) } : instantiate(p));
        R.reader.readFileAsText = async (p) => (String(p).endsWith("VERSION") ? "9.9.9-other" : readFileAsText(p));
        const before = await withGraph(R, async (_g, db) => ({ fingerprint: db.getFingerprint(), version: await db.getGlobalVersion() }));

        const error = await sync(R, { resetToHostname: "host-a", journalReset: resetJournalReceiverToSnapshot }).catch((e) => e);
        expect(error).toBeInstanceOf(Error);
        expect(isJournalVersionCompatibilityError(error) || isJournalVersionCompatibilityError(error && error.cause)).toBe(true);
        const after = await withGraph(R, async (_g, db) => ({ fingerprint: db.getFingerprint(), version: await db.getGlobalVersion() }));
        expect(after).toEqual(before);
    });

    test("a new device that syncs before authoring anything does not break its peers' sync", async () => {
        const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "new-device-remote-")), "remote.git");
        const S = hostCapabilities("host-a", remote);
        const N = hostCapabilities("host-n", remote);
        N.datetime.advanceByDuration(fromMinutes(1));
        await S.git.call("init", "--bare", "--quiet", "--", remote);
        await seedBranch(S, remote, "host-a");
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);

        // A third host's history reaches S, so S's pointer moves and its inactive
        // replica becomes a faithful mirror.
        const P = hostCapabilities("host-p", remote);
        P.datetime.advanceByDuration(fromMinutes(2));
        await seedBranch(P, remote, "host-p");
        await withGraph(P, (g) => g.pull("wrap", ["p"]));
        await sync(P);
        await sync(S);
        const mirrorOf = (capabilities) => withGraph(capabilities, async (_g, db) => db._mirrorMarker());
        const mirrorBefore = await mirrorOf(S);
        expect(mirrorBefore).toBeDefined();

        // A brand-new device: a fresh database that has authored nothing, then a sync,
        // which pushes its empty checkpoint before merging.
        await seedBranch(N, remote, "host-n");
        await withGraph(N, async () => undefined);
        await sync(N);

        // The peer's next sync meets that empty branch and must not fail on it, nor pay
        // for it: there is nothing to import, so its inactive replica stays the faithful
        // mirror it was rather than being overwritten by a scan of the empty branch.
        await sync(S);
        expect(await mirrorOf(S)).toEqual(mirrorBefore);
        await replayCheck(S);

        // Once the new device authors something, the peer imports it.
        await withGraph(N, (g) => g.pull("wrap", ["n"]));
        await sync(N);
        await sync(S);
        await replayCheck(S);
        expect((await withGraph(S, (g) => g.getValue("wrap", ["n"])))?.description).toBe("wrap leaf n");
    });
});
