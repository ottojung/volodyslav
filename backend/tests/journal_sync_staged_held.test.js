/**
 * A Journal receiver synchronizes from a host's Git snapshot by staging only the change
 * into its inactive replica, and the work is bounded by the change rather than by the
 * graph or the history.
 *
 * The production synchronization reads the host's snapshot key by key from its Git commit
 * (`openHeldGitSnapshot`), brings the inactive replica up to the active one by the Journal
 * records between them, stages the synchronization into it and moves the replica pointer
 * (`publishSyncStaged`). These tests drive `synchronizeNoLock` over a real checkpoint
 * repository and check that:
 *
 * - the receiver's rows are exactly what the oracle projection of its own retained journal
 *   lowers to, so writing only the changed rows is a correct lowering;
 * - the keys read from the host, the keys copied to bring the inactive replica up, the
 *   nodes rewritten and the operations staged do not grow with the size of the graph when
 *   the change stays the same;
 * - a fault while staging leaves the active replica at its previous cut with nothing
 *   beyond it, so its next checkpoint is one installation recovery accepts, and a retry
 *   completes the synchronization after making the inactive replica a whole copy;
 * - an import larger than the held bound is merged through the ordinary path.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");

const {
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    checkpointDatabase,
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    journalTextToString,
    parseGraphScheme,
    renderToFilesystem,
    stringToJournalText,
    synchronizeNoLock,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
} = require("../src/generators/incremental_graph");
const {
    JOURNAL_STATE_KEY,
    makeJournalRecordKey,
    readCommittedWriterState,
} = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { planSyncPublication } = require("../src/generators/incremental_graph/journal_publish");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const {
    journalAuthorToString,
    makeJournalAuthor,
    makeReplicaSource,
    requireSuccessorJournalSequence,
} = require("../src/generators/incremental_graph/journal");
const { projectRetainedJournal, snapshotFromRenderedReplica, syncJournalReceiverFromHeld, syncJournalReceiverToSource } = require("./merge_rules_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(300000);

/** @param {string} label */
function capabilitiesFor(label) {
    fs.mkdtempSync(path.join(os.tmpdir(), `journal-sync-staged-${label}-`));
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
 * A three-level graph whose leaves read a mutable `world`, so two installations can hold
 * conflicting values of the same node: `pair(x)` reads both `wrap(x)` and `leaf(x)`, so a
 * change to one leaf reaches a node through two paths.
 */
async function makeWorldGraph(capabilities, db, world) {
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "leaf(x)",
            inputs: [],
            computor: async (_inputs, _old, bindings) => ({
                type: "entry_description",
                description: "leaf " + String(bindings[0]) + "=" + String(world[String(bindings[0])]),
            }),
            isDeterministic: false,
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
        {
            output: "pair(x)",
            inputs: ["wrap(x)", "leaf(x)"],
            computor: async (inputs) => ({
                type: "entry_description",
                description: "pair " + String(inputs[0]?.description) + "/" + String(inputs[1]?.description),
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
        /**
         * @param {object} sourceCapabilities
         * @param {object} sourceDatabase
         * @param {(renderedReplica: string) => void} [tamper] - Changes the rendered
         *   files before they are committed.
         */
        async publish(sourceCapabilities, sourceDatabase, tamper) {
            const rendered = path.join(workTree, DATABASE_SUBPATH, "r");
            await renderToFilesystem(
                sourceCapabilities,
                sourceDatabase,
                rendered,
                sourceDatabase.currentReplicaName()
            );
            if (tamper !== undefined) tamper(rendered);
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
 * With `ordinary`, no held synchronization is supplied, so every host is merged through
 * the ordinary worktree path. A held synchronization whose import is larger than
 * `importBound` declines, and the host is merged through the ordinary path; such a run is
 * recorded as `deferred`.
 *
 * @param {object} capabilities
 * @param {{ordinary?: boolean, importBound?: number}} [options]
 * @returns {Promise<Array<{deferred: boolean, changed: boolean, keysRead: number, stats: object | undefined}>>}
 */
async function synchronize(capabilities, options = {}) {
    const runs = [];
    await synchronizeNoLock(capabilities, {
        journalSync: syncJournalReceiverToSource,
        journalSourceIncorporated: isSourceSnapshotIncorporated,
        journalSyncFromHeld: options.ordinary === true ? undefined : async (request) => {
            const result = await syncJournalReceiverFromHeld({ ...request, importBound: options.importBound });
            runs.push({
                deferred: result === undefined,
                changed: result?.changed ?? false,
                keysRead: request.held.requestCount(),
                stats: result?.stats,
            });
            return result;
        },
    });
    return runs;
}

/**
 * The foreign record keys the receiver's active Journal physically holds, whether or not
 * its committed frontier names them.
 */
async function foreignRecordKeys(db) {
    const own = "record|" + db.getFingerprint() + "|";
    const keys = [];
    for await (const key of db.getSchemaStorage().journal.keys()) {
        const text = String(key);
        if (text.startsWith("record|") && !text.startsWith(own)) keys.push(text);
    }
    return keys;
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
 * receiver's stored rows: staging only the change must leave the receiver exactly where a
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
 * Count the scans of the retained proof-summary shards that the installation's databases
 * start from now on: each reads every node's shard (`readRetainedReplayState`).
 *
 * A sublevel's key iterator is the root LevelDB instance's, so wrapping the root sees it.
 *
 * @param {object} capabilities
 * @returns {() => number}
 */
function countRetainedShardScans(capabilities) {
    let scans = 0;
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (databasePath) => {
        const level = initialize(databasePath);
        const keys = level.keys.bind(level);
        level.keys = (/** @type {any} */ options, /** @type {Array<unknown>} */ ...rest) => {
            const lower = options === undefined || options === null ? undefined : options.gte;
            if (typeof lower === "string" && lower.includes("!journal!retained_state|node")) scans += 1;
            return keys(options, ...rest);
        };
        return level;
    };
    return () => scans;
}

/**
 * Build a source with `size` wrapped nodes and a receiver with one of its own, sync once,
 * then twice more after adding `added` nodes on the source each time. The third
 * synchronization is the measured one: the inactive replica it stages into lags the active
 * one by exactly the second synchronization's change.
 */
async function scenario(label, size, added) {
    const receiverCapabilities = capabilitiesFor(label + "-receiver");
    const shardScans = countRetainedShardScans(receiverCapabilities);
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

    for (let i = size + added; i < size + 2 * added; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
    await remote.publish(sourceCapabilities, source);
    const scansBeforeThird = shardScans();
    const third = await synchronize(receiverCapabilities);
    const thirdShardScans = shardScans() - scansBeforeThird;
    await source.close();
    await remote.dispose();

    const reopened = await getRootDatabase(receiverCapabilities);
    return { reopened, first, second, third, thirdShardScans, worktrees, receiverReplica, sourceFingerprint: source.getFingerprint(), receiverCapabilities };
}

describe("held staged synchronization", () => {
    test("publishes exactly the full lowering of the receiver's journal, through the inactive replica", async () => {
        const { reopened, first, second, third, worktrees, receiverReplica, sourceFingerprint } =
            await scenario("lowering", 6, 1);
        try {
            expect(first).toHaveLength(1);
            expect(first[0].changed).toBe(true);
            expect(second).toHaveLength(1);
            expect(second[0].changed).toBe(true);
            expect(third[0].changed).toBe(true);
            expect(worktrees.adds).toBe(0);
            // Each synchronization moved the pointer, so after three the receiver is on the
            // replica it did not start on.
            expect(reopened.currentReplicaName()).not.toBe(receiverReplica);
            // The first staged synchronization made the inactive replica a whole copy, the
            // pointer having never moved before; the later ones brought it up from the
            // Journal records between the two replicas.
            expect(first[0].stats.catchUp.whole).toBe(true);
            expect(second[0].stats.catchUp.whole).toBe(false);
            expect(third[0].stats.catchUp.whole).toBe(false);
            expect(third[0].stats.catchUp.records).toBeGreaterThan(0);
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
            const { third: s } = small;
            const { third: l } = large;
            expect(s[0].changed && l[0].changed).toBe(true);
            // Keys read from the host's Git snapshot: its metadata, the new records and the
            // one key past its head.
            expect(l[0].keysRead).toBe(s[0].keysRead);
            expect(l[0].stats.importedRecords).toBe(s[0].stats.importedRecords);
            // Each new record is read from Git once, however many passes read it, and
            // the check for a record past the peer's head reads one key more, as does the
            // comparison of the last records both already hold: a writer state record,
            // which names no time, and the record before it.
            expect(l[0].keysRead).toBe(4 + l[0].stats.importedRecords + 3);
            expect(l[0].stats.changedNodes).toBe(s[0].stats.changedNodes);
            expect(l[0].stats.stagedOperations).toBe(s[0].stats.stagedOperations);
            // Six new nodes (three leaves, three wraps).
            expect(l[0].stats.changedNodes).toBe(6);
            // Bringing the inactive replica up read the second synchronization's records
            // and copied the keys they reach, the same at both sizes.
            expect(l[0].stats.catchUp.whole).toBe(false);
            expect(l[0].stats.catchUp.records).toBe(s[0].stats.catchUp.records);
            expect(l[0].stats.catchUp.nodes).toBe(s[0].stats.catchUp.nodes);
            expect(l[0].stats.catchUp.copiedKeys).toBe(s[0].stats.catchUp.copiedKeys);
            // The first synchronization of the larger graph read proportionally more.
            expect(large.first[0].keysRead).toBeGreaterThan(small.first[0].keysRead);
            // The third synchronization takes the retained state the second one left in
            // the process instead of reading every node's shard.
            expect(small.thirdShardScans).toBe(0);
            expect(large.thirdShardScans).toBe(0);
            // And the checkpoint after it renders only the keys the records since the last one reach.
            for (const run of [small, large]) {
                run.receiverCapabilities.logger.logDebug.mockClear();
                await checkpointDatabase(run.receiverCapabilities, "after the third synchronization", run.reopened);
                const incremental = run.receiverCapabilities.logger.logDebug.mock.calls.filter(
                    (/** @type {Array<any>} */ call) => call[1] === "Rendered only the changed keys for checkpoint"
                );
                expect(incremental).toHaveLength(1);
                run.rendered = incremental[0][0].rendered;
            }
            expect(large.rendered).toBe(small.rendered);
            // The catch-up's copies are not rendered: they are what the work tree already shows.
            expect(large.rendered).toBeLessThanOrEqual(l[0].stats.stagedOperations);
        } finally {
            await small.reopened.close();
            await large.reopened.close();
        }
    });

    test("a fault while staging leaves the previous cut, nothing beyond it, and a recoverable checkpoint", async () => {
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

        // The last staging batch writes the staged committed writer state with graph rows
        // of the inactive replica; the records it imports went out in an earlier batch of
        // the same staging.
        let failStaging = true;
        let stagingsRefused = 0;
        const initialize = receiverCapabilities.levelDatabase.initialize;
        receiverCapabilities.levelDatabase.initialize = (databasePath) => {
            const level = initialize(databasePath);
            const batch = level.batch.bind(level);
            level.batch = (operations, options) => {
                const keys = operations.map((operation) => String(operation.key));
                const isStaging = keys.some((key) => key.endsWith("!journal!state")) &&
                    keys.some((key) => key.includes("!values!")) &&
                    keys.some((key) => key.includes("!journal!occurrence|"));
                if (failStaging && isStaging) {
                    stagingsRefused += 1;
                    return Promise.reject(new Error("injected staging failure"));
                }
                return batch(operations, options);
            };
            return level;
        };
        await expect(synchronize(receiverCapabilities)).rejects.toThrow("injected staging failure");
        expect(stagingsRefused).toBe(1);
        failStaging = false;

        const before = await getRootDatabase(receiverCapabilities);
        try {
            const committed = await readCommittedWriterState(before.getSchemaStorage().journal, before.getFingerprint(), true);
            if (committed instanceof Error) throw committed;
            expect([...committed.committedFrontier.keys()].map(journalAuthorToString))
                .toEqual([before.getFingerprint()]);
            // Nothing of the failed import reached the active replica.
            expect(await foreignRecordKeys(before)).toEqual([]);
            await expectStoredEqualsFullLowering(before);
            // So the next checkpoint renders a branch installation recovery accepts.
            await checkpointDatabase(receiverCapabilities, "checkpoint after a failed staging", before);
        } finally {
            await before.close();
        }
        const rendered = path.join(
            receiverCapabilities.environment.workingDirectory(),
            CHECKPOINT_WORKING_PATH,
            DATABASE_SUBPATH,
            "r"
        );
        await expect(snapshotFromRenderedReplica(receiverCapabilities, rendered)).resolves.toBeDefined();

        const retry = await synchronize(receiverCapabilities);
        await remote.dispose();
        expect(retry[0].changed).toBe(true);
        // The failed staging wrote the inactive replica, so the retry could not vouch for
        // it and made it a whole copy of the active one before staging again.
        expect(retry[0].stats.catchUp.whole).toBe(true);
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

    test("a staging refused for a malformed value writes nothing, so a retry needs no whole copy", async () => {
        const receiverCapabilities = capabilitiesFor("malformed-receiver");
        const receiver = await getRootDatabase(receiverCapabilities);
        await (await makeGraph(receiverCapabilities, receiver)).pull("wrap", ["own"]);
        await receiver.close();

        const sourceCapabilities = capabilitiesFor("malformed-source");
        const source = await getRootDatabase(sourceCapabilities);
        const sourceGraph = await makeGraph(sourceCapabilities, source);
        for (let i = 0; i < 4; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
        const remote = await makeRemote(receiverCapabilities);
        await remote.publish(sourceCapabilities, source);
        const first = await synchronize(receiverCapabilities);
        expect(first[0].stats.catchUp.whole).toBe(true);

        // The host publishes a value record of leaf(bad) whose payload is not an
        // `entry_description`: the receiver imports it and its projection selects it.
        await sourceGraph.pull("wrap", ["bad"]);
        let tampered = 0;
        await remote.publish(sourceCapabilities, source, (rendered) => {
            for (const name of fs.readdirSync(path.join(rendered, "journal"))) {
                if (!name.startsWith("record|")) continue;
                const file = path.join(rendered, "journal", name);
                const record = JSON.parse(fs.readFileSync(file, "utf8"));
                if (record.kind !== "value" || record.node !== JSON.stringify({ head: "leaf", args: ["bad"] })) continue;
                record.payload = { type: "entry_description", description: 7 };
                fs.writeFileSync(file, JSON.stringify(record));
                tampered += 1;
            }
        });
        expect(tampered).toBe(1);
        await expect(synchronize(receiverCapabilities)).rejects.toThrow("description");

        // The host publishes its records as they are, and the retry stages from the
        // inactive replica as it was: the refused staging wrote nothing into it.
        await remote.publish(sourceCapabilities, source);
        await source.close();
        const retry = await synchronize(receiverCapabilities);
        await remote.dispose();
        expect(retry[0].changed).toBe(true);
        expect(retry[0].stats.catchUp.whole).toBe(false);
        const after = await getRootDatabase(receiverCapabilities);
        try {
            await expectStoredEqualsFullLowering(after);
        } finally {
            await after.close();
        }
    });

    test("an import larger than the held bound is merged through the ordinary path", async () => {
        const receiverCapabilities = capabilitiesFor("bound-receiver");
        const receiver = await getRootDatabase(receiverCapabilities);
        await (await makeGraph(receiverCapabilities, receiver)).pull("wrap", ["own"]);
        await receiver.close();

        const sourceCapabilities = capabilitiesFor("bound-source");
        const source = await getRootDatabase(sourceCapabilities);
        const sourceGraph = await makeGraph(sourceCapabilities, source);
        for (let i = 0; i < 4; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
        const remote = await makeRemote(receiverCapabilities);
        await remote.publish(sourceCapabilities, source);
        await source.close();
        const worktrees = countWorktreeAdds(receiverCapabilities);

        const runs = await synchronize(receiverCapabilities, { importBound: 1 });
        await remote.dispose();

        // The held synchronization declined after reading only the host's metadata, and
        // the ordinary merge checked the host out and imported it.
        expect(runs).toHaveLength(1);
        expect(runs[0].deferred).toBe(true);
        expect(runs[0].keysRead).toBe(4);
        expect(worktrees.adds).toBe(1);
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
    test("shared nodes changed on both sides still publish exactly the full lowering", async () => {
        const expectReceiverLowering = async () => {
            const db = await getRootDatabase(receiverCapabilities);
            try {
                await expectStoredEqualsFullLowering(db);
            } finally {
                await db.close();
            }
        };
        const receiverCapabilities = capabilitiesFor("shared-receiver");
        const receiverWorld = { a: "r1", b: "r1", c: "r1" };
        let receiver = await getRootDatabase(receiverCapabilities);
        let receiverGraph = await makeWorldGraph(receiverCapabilities, receiver, receiverWorld);
        await receiverGraph.pull("pair", ["a"]);
        await receiverGraph.pull("pair", ["c"]);
        await receiver.close();

        const sourceCapabilities = capabilitiesFor("shared-source");
        const sourceWorld = { a: "s1", b: "s1", c: "s1" };
        const source = await getRootDatabase(sourceCapabilities);
        const sourceGraph = await makeWorldGraph(sourceCapabilities, source, sourceWorld);
        await sourceGraph.pull("pair", ["a"]);
        await sourceGraph.pull("pair", ["b"]);
        const remote = await makeRemote(receiverCapabilities);
        try {
            await remote.publish(sourceCapabilities, source);
            expect((await synchronize(receiverCapabilities))[0].changed).toBe(true);
            await expectReceiverLowering();

            // The source changes a node both installations hold, and one only the receiver holds.
            sourceWorld.a = "s2";
            await sourceGraph.invalidate("leaf", ["a"]);
            await sourceGraph.pull("pair", ["a"]);
            sourceWorld.c = "s2";
            await sourceGraph.pull("pair", ["c"]);
            await remote.publish(sourceCapabilities, source);
            expect((await synchronize(receiverCapabilities))[0].changed).toBe(true);
            await expectReceiverLowering();

            // Both sides now change shared nodes, and the source leaves one invalidated.
            receiver = await getRootDatabase(receiverCapabilities);
            receiverGraph = await makeWorldGraph(receiverCapabilities, receiver, receiverWorld);
            receiverWorld.b = "r3";
            await receiverGraph.invalidate("leaf", ["b"]);
            await receiverGraph.pull("pair", ["b"]);
            await receiver.close();
            sourceWorld.a = "s3";
            await sourceGraph.invalidate("leaf", ["a"]);
            await remote.publish(sourceCapabilities, source);
            expect((await synchronize(receiverCapabilities))[0].changed).toBe(true);
            await expectReceiverLowering();
        } finally {
            await source.close();
            await remote.dispose();
        }
    });
});

/**
 * Synchronize a receiver from a source whose rendered snapshot `damage` changed after the
 * source published it locally, and answer what the synchronization reported and how many
 * writers the receiver's committed frontier names afterwards.
 *
 * @param {string} label
 * @param {(journal: object, source: object, receiverFingerprint: string) => Promise<void>} damage
 * @param {{ordinary?: boolean}} options
 */
async function syncFromDamagedSource(label, damage, options) {
    const receiverCapabilities = capabilitiesFor(label + "-receiver");
    const receiver = await getRootDatabase(receiverCapabilities);
    await (await makeGraph(receiverCapabilities, receiver)).pull("wrap", ["own"]);
    const receiverFingerprint = receiver.getFingerprint();
    await receiver.close();

    const sourceCapabilities = capabilitiesFor(label + "-source");
    const source = await getRootDatabase(sourceCapabilities);
    const sourceGraph = await makeGraph(sourceCapabilities, source);
    for (let i = 0; i < 2; i += 1) await sourceGraph.pull("wrap", ["k" + i]);
    await damage(source.getSchemaStorage().journal, source, receiverFingerprint);
    const remote = await makeRemote(receiverCapabilities);
    await remote.publish(sourceCapabilities, source);
    await source.close();
    /** @type {unknown} */
    let failure;
    try {
        await synchronize(receiverCapabilities, options);
    } catch (error) {
        failure = error;
    } finally {
        await remote.dispose();
    }
    const after = await getRootDatabase(receiverCapabilities);
    try {
        const committed = await readCommittedWriterState(after.getSchemaStorage().journal, after.getFingerprint(), true);
        if (committed instanceof Error) throw committed;
        return { failure, writers: committed.committedFrontier.size };
    } finally {
        await after.close();
    }
}

/** @type {Array<[string, (journal: any, source: any, receiverFingerprint: string) => Promise<void>]>} */
const sourceDamages = [
    ['holds a record of its own writer past its committed head', async (journal, source) => {
        const committed = await readCommittedWriterState(journal, source.getFingerprint(), true);
        if (committed instanceof Error) throw committed;
        const head = makeJournalRecordKey(committed.localWriter, committed.writerHead);
        const past = makeJournalRecordKey(committed.localWriter, requireSuccessorJournalSequence(committed.writerHead));
        await journal.put(past, await journal.get(head));
    }],
    ['commits a frontier naming a record it does not hold', async (journal, _source, receiverFingerprint) => {
        const state = JSON.parse(journalTextToString(await journal.get(JOURNAL_STATE_KEY)));
        state.committedFrontier.push([receiverFingerprint, "1"]);
        state.committedFrontier.sort((/** @type {[string]} */ a, /** @type {[string]} */ b) => (a[0] < b[0] ? -1 : 1));
        await journal.put(JOURNAL_STATE_KEY, stringToJournalText(JSON.stringify(state)));
    }],
    ['has no committed writer state', async (journal) => {
        await journal.del(JOURNAL_STATE_KEY);
    }],
    ['has a malformed committed writer state', async (journal) => {
        await journal.put(JOURNAL_STATE_KEY, stringToJournalText('{not json'));
    }],
];

describe("a damaged held source", () => {
    for (const [description, damage] of sourceDamages) {
        test(`is refused from its commit as by the ordinary path when it ${description}`, async () => {
            const ordinary = await syncFromDamagedSource("damaged-ordinary", damage, { ordinary: true });
            const inPlace = await syncFromDamagedSource("damaged-held", damage, {});
            expect(ordinary.failure).toBeDefined();
            expect(inPlace.failure).toBeDefined();
            // Both report the same error; only the hosts' fingerprints and paths differ.
            const anonymous = (/** @type {unknown} */ failure) =>
                String(failure).replace(/[a-z]{16}/g, "W").replace(/\/tmp\/\S*/g, "P");
            expect(anonymous(inPlace.failure)).toBe(anonymous(ordinary.failure));
            expect(ordinary.writers).toBe(1);
            expect(inPlace.writers).toBe(1);
        });
    }
});

describe("a held synchronization persists no transport locator", () => {
    test("no raw key, and no render bookkeeping value, names a host, a branch or a commit", async () => {
        const { reopened, second, receiverCapabilities } = await scenario("locator", 4, 2);
        try {
            expect(second[0].deferred).toBe(false);
            await checkpointDatabase(receiverCapabilities, "after the held synchronization", reopened);
            const hostname = receiverCapabilities.environment.hostname();
            const locators = [hostname, "source-host", "_h_"];
            /** @type {Array<string>} */
            const keys = [];
            /** @type {Array<string>} */
            const bookkeepingValues = [];
            // The whole LevelDB instance, render bookkeeping included, which the
            // database's own raw enumeration leaves out.
            for await (const [key, value] of reopened.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
                const text = String(key);
                keys.push(text);
                if (text.startsWith("!_render_")) bookkeepingValues.push(String(value));
            }
            expect(bookkeepingValues.length).toBeGreaterThan(0);
            for (const value of bookkeepingValues) {
                for (const locator of locators) expect(value.includes(locator)).toBe(false);
                expect(/[0-9a-f]{40}/.test(value)).toBe(false);
            }
            expect(keys.some((key) => key === "!_render_state!base")).toBe(true);
            for (const key of keys) {
                for (const locator of locators) expect(key.includes(locator)).toBe(false);
            }
        } finally {
            await reopened.close();
        }
    });
});
