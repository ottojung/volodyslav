/**
 * A Journal receiver synchronizes from a host's Git snapshot in place, and the work is
 * bounded by the change rather than by the graph or the history.
 *
 * The production synchronization reads the host's snapshot key by key from its Git commit
 * (`openHeldGitSnapshot`) and publishes into the receiver's own active replica
 * (`publishSyncInPlace`). These tests drive `synchronizeNoLock` over a real checkpoint
 * repository and check three things:
 *
 * - the receiver's rows are exactly what the oracle projection of its own retained journal
 *   lowers to, so writing only the changed rows is a correct lowering;
 * - the keys read from the host, the nodes rewritten and the size of the cutover batch do
 *   not grow with the size of the graph when the change stays the same;
 * - a fault before the cutover batch leaves the receiver at its previous cut, and a retry
 *   completes the synchronization.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const {
    DATABASE_SUBPATH,
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
    renderToFilesystem,
    synchronizeNoLock,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
    syncJournalReceiverFromHeld,
    syncJournalReceiverToSource,
} = require("../src/generators/incremental_graph");
const {
    readCommittedWriterState,
    readRetainedJournal,
} = require("../src/generators/incremental_graph/journal_store");
const { planSyncPublication } = require("../src/generators/incremental_graph/journal_publish");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const {
    journalAuthorToString,
    makeJournalAuthor,
    makeReplicaSource,
    projectRetainedJournal,
} = require("../src/generators/incremental_graph/journal");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(300000);

/** @param {string} label */
function capabilitiesFor(label) {
    fs.mkdtempSync(path.join(os.tmpdir(), `journal-sync-in-place-${label}-`));
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/**
 * A two-level parametric graph: `wrap(x)` reads `leaf(x)`, so a synchronization has
 * dependency edges and validity rows to maintain.
 */
async function makeGraph(capabilities, db) {
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "leaf(x)",
            inputs: [],
            computor: async (_inputs, _old, bindings) => ({
                type: "entry_description",
                description: "leaf " + String(bindings[0]),
            }),
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "wrap(x)",
            inputs: ["leaf(x)"],
            computor: async (inputs) => ({
                type: "entry_description",
                description: "wrap of " + String(inputs[0]?.description),
            }),
            isDeterministic: true,
            hasSideEffects: false,
        },
    ]);
}

/**
 * The checkpoint remote with the receiver's own branch and a source host branch, plus a
 * work tree that republishes the source branch on demand.
 */
async function makeRemote(receiverCapabilities) {
    const capabilities = receiverCapabilities;
    const remotePath = capabilities.environment.generatorsRepository();
    const ownBranch = `${capabilities.environment.hostname()}-main`;
    const sourceBranch = "source-host-main";
    const workTree = await capabilities.creator.createTemporaryDirectory();
    const git = (...args) => capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
    await capabilities.git.call("init", "--bare", "--", remotePath);
    await capabilities.git.call("init", "--initial-branch", ownBranch, "--", workTree);
    await git("commit", "--quiet", "--allow-empty", "-m", "seed");
    await git("remote", "add", "origin", "--", remotePath);
    await git("push", "--quiet", "origin", ownBranch);
    await git("checkout", "--quiet", "-b", sourceBranch);
    return {
        async publish(sourceCapabilities, sourceDatabase) {
            await renderToFilesystem(
                sourceCapabilities,
                sourceDatabase,
                path.join(workTree, DATABASE_SUBPATH, "r"),
                sourceDatabase.currentReplicaName()
            );
            await git("add", "--all");
            await git("commit", "--quiet", "--allow-empty", "-m", "publish");
            await git("push", "--quiet", "--force", "origin", sourceBranch);
        },
        async dispose() {
            await capabilities.deleter.deleteDirectory(workTree);
        },
    };
}

/**
 * Run the production synchronization, recording what each held synchronization did.
 *
 * @returns {Promise<Array<{changed: boolean, keysRead: number, stats: object | undefined}>>}
 */
async function synchronize(capabilities) {
    const runs = [];
    await synchronizeNoLock(capabilities, {
        journalSync: syncJournalReceiverToSource,
        journalSourceIncorporated: isSourceSnapshotIncorporated,
        journalSyncFromHeld: async (request) => {
            const result = await syncJournalReceiverFromHeld(request);
            runs.push({ changed: result.changed, keysRead: request.held.requestCount(), stats: result.stats });
            return result;
        },
    });
    return runs;
}

/** Count `git worktree add` calls the synchronization issues. */
function countWorktreeAdds(capabilities) {
    const counter = { adds: 0 };
    const original = capabilities.git;
    const wrapped = Object.create(original);
    wrapped.call = (...args) => {
        if (args.includes("worktree") && args.includes("add")) counter.adds += 1;
        return original.call(...args);
    };
    capabilities.git = wrapped;
    return counter;
}

/**
 * Every row the full lowering of the oracle projection would write, checked against the
 * receiver's stored rows: in-place publication must leave the receiver exactly where a
 * whole-replica rebuild would.
 */
async function expectStoredEqualsFullLowering(db) {
    const storage = db.getSchemaStorage();
    const fingerprint = db.getFingerprint();
    const localWriter = makeJournalAuthor(fingerprint);
    if (localWriter instanceof Error) throw localWriter;
    const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
    const committed = await readCommittedWriterState(storage.journal, fingerprint, true);
    if (committed instanceof Error) throw committed;
    const retained = await readRetainedJournal(storage.journal, committed);
    if (retained instanceof Error) throw retained;
    const projection = await projectRetainedJournal({
        source: makeReplicaSource(retained),
        localWriter,
        currentInputKeysOfNode: (nodeKeyString) => template(nodeKeyString) ?? [],
    });
    if (projection instanceof Error) throw projection;
    const operations = await planSyncPublication({
        target: storage,
        outcome: { records: [], projection, publication: { writerState: committed } },
    });
    /** @type {Map<object, Map<string, {key: unknown, value: unknown}>>} */
    const net = new Map();
    for (const operation of operations) {
        const bucket = net.get(operation.sublevel) ?? new Map();
        net.set(operation.sublevel, bucket);
        bucket.set(JSON.stringify(operation.key), {
            key: operation.key,
            value: operation.type === "put" ? operation.value : undefined,
        });
    }
    let checked = 0;
    for (const [sublevel, bucket] of net) {
        for (const { key, value } of bucket.values()) {
            const stored = await sublevel.get(key);
            if (value === undefined) {
                expect({ key, stored }).toEqual({ key, stored: undefined });
            } else {
                expect({ key, stored: JSON.parse(JSON.stringify(stored ?? null)) })
                    .toEqual({ key, stored: JSON.parse(JSON.stringify(value)) });
            }
            checked += 1;
        }
    }
    expect(checked).toBeGreaterThan(0);
}

/**
 * Build a source with `size` wrapped nodes and a receiver with one of its own, sync once,
 * then add `added` nodes on the source and sync again.
 */
async function scenario(label, size, added) {
    const receiverCapabilities = capabilitiesFor(label + "-receiver");
    const receiver = await getRootDatabase(receiverCapabilities);
    const receiverGraph = await makeGraph(receiverCapabilities, receiver);
    await receiverGraph.pull("wrap", ["own"]);
    const receiverReplica = receiver.currentReplicaName();
    await receiver.close();

    const sourceCapabilities = capabilitiesFor(label + "-source");
    let source = await getRootDatabase(sourceCapabilities);
    let sourceGraph = await makeGraph(sourceCapabilities, source);
    for (let i = 0; i < size; i += 1) await sourceGraph.pull("wrap", ["k" + i]);

    const remote = await makeRemote(receiverCapabilities);
    await remote.publish(sourceCapabilities, source);
    const worktrees = countWorktreeAdds(receiverCapabilities);
    const first = await synchronize(receiverCapabilities);

    for (let i = size; i < size + added; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
    await remote.publish(sourceCapabilities, source);
    const second = await synchronize(receiverCapabilities);
    await source.close();
    await remote.dispose();

    const reopened = await getRootDatabase(receiverCapabilities);
    return { reopened, first, second, worktrees, receiverReplica, sourceFingerprint: source.getFingerprint() };
}

describe("held in-place synchronization", () => {
    test("publishes exactly the full lowering of the receiver's journal, in its own replica", async () => {
        const { reopened, first, second, worktrees, receiverReplica, sourceFingerprint } =
            await scenario("lowering", 6, 2);
        try {
            expect(first).toHaveLength(1);
            expect(first[0].changed).toBe(true);
            expect(second).toHaveLength(1);
            expect(second[0].changed).toBe(true);
            expect(worktrees.adds).toBe(0);
            expect(reopened.currentReplicaName()).toBe(receiverReplica);
            const retained = await readRetainedJournal(reopened.getSchemaStorage().journal);
            if (retained instanceof Error) throw retained;
            const authors = new Set([...retained.values()].flat().map((r) => journalAuthorToString(r.id.author)));
            expect(authors.has(sourceFingerprint)).toBe(true);
            expect(authors.has(reopened.getFingerprint())).toBe(true);
            await expectStoredEqualsFullLowering(reopened);
            const rows = [];
            for await (const key of reopened.getSchemaStorage().values.keys()) rows.push(key);
            // 8 wrapped source nodes and 1 own, each with its leaf.
            expect(rows).toHaveLength(18);
        } finally {
            await reopened.close();
        }
    });

    test("the work of a synchronization does not grow with the graph when the change is the same", async () => {
        const small = await scenario("bound-small", 8, 3);
        const large = await scenario("bound-large", 64, 3);
        try {
            await expectStoredEqualsFullLowering(small.reopened);
            await expectStoredEqualsFullLowering(large.reopened);
            const { second: s } = small;
            const { second: l } = large;
            expect(s[0].changed && l[0].changed).toBe(true);
            // Keys read from the host's Git snapshot: its metadata and the new records only.
            expect(l[0].keysRead).toBe(s[0].keysRead);
            expect(l[0].stats.streamedRecords).toBe(s[0].stats.streamedRecords);
            // Each new record is read from Git once, however many passes read it.
            expect(l[0].keysRead).toBe(4 + l[0].stats.streamedRecords);
            expect(l[0].stats.changedNodes).toBe(s[0].stats.changedNodes);
            expect(l[0].stats.cutoverOperations).toBe(s[0].stats.cutoverOperations);
            // Six new nodes (three leaves, three wraps).
            expect(l[0].stats.changedNodes).toBe(6);
            // The first synchronization of the larger graph read proportionally more.
            expect(large.first[0].keysRead).toBeGreaterThan(small.first[0].keysRead);
        } finally {
            await small.reopened.close();
            await large.reopened.close();
        }
    });

    test("a fault before the cutover leaves the previous cut, and a retry completes", async () => {
        const receiverCapabilities = capabilitiesFor("fault-receiver");
        const receiver = await getRootDatabase(receiverCapabilities);
        await (await makeGraph(receiverCapabilities, receiver)).pull("wrap", ["own"]);
        await receiver.close();

        const sourceCapabilities = capabilitiesFor("fault-source");
        const source = await getRootDatabase(sourceCapabilities);
        const sourceGraph = await makeGraph(sourceCapabilities, source);
        for (let i = 0; i < 4; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
        const remote = await makeRemote(receiverCapabilities);
        await remote.publish(sourceCapabilities, source);
        await source.close();

        let failCutover = true;
        const initialize = receiverCapabilities.levelDatabase.initialize;
        receiverCapabilities.levelDatabase.initialize = (databasePath) => {
            const level = initialize(databasePath);
            const batch = level.batch.bind(level);
            level.batch = (operations, options) => {
                const keys = operations.map((operation) => String(operation.key));
                if (failCutover && keys.some((key) => key.endsWith("!journal!state"))) {
                    return Promise.reject(new Error("injected cutover failure"));
                }
                return batch(operations, options);
            };
            return level;
        };
        await expect(synchronize(receiverCapabilities)).rejects.toThrow();

        failCutover = false;
        const before = await getRootDatabase(receiverCapabilities);
        try {
            const committed = await readCommittedWriterState(before.getSchemaStorage().journal, before.getFingerprint(), true);
            if (committed instanceof Error) throw committed;
            expect([...committed.committedFrontier.keys()].map(journalAuthorToString))
                .toEqual([before.getFingerprint()]);
            await expectStoredEqualsFullLowering(before);
        } finally {
            await before.close();
        }

        const retry = await synchronize(receiverCapabilities);
        await remote.dispose();
        expect(retry[0].changed).toBe(true);
        const after = await getRootDatabase(receiverCapabilities);
        try {
            await expectStoredEqualsFullLowering(after);
            const committed = await readCommittedWriterState(after.getSchemaStorage().journal, after.getFingerprint(), true);
            if (committed instanceof Error) throw committed;
            expect(committed.committedFrontier.size).toBe(2);
        } finally {
            await after.close();
        }
    });
});
