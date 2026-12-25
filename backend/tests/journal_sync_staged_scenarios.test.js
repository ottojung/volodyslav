/**
 * Staged synchronization scenarios run through a real remote, each checked against four
 * oracles after the synchronization:
 *
 * - the stored rows equal the full lowering of the receiver's own retained Journal
 *   (`planSyncPublication` over `projectRetainedJournal`);
 * - the retained replay state the process keeps in memory equals what its shards hold,
 *   and is present, so the next synchronization does not reload the shards;
 * - an incremental checkpoint render equals a full render of the replica; and
 * - bringing the inactive replica up to the active one by the Journal records between
 *   them, on a copy of the database, leaves the two replicas byte for byte the same.
 *
 * Each scenario is one a mutation of the change-only publication survived the rest of the
 * suite with: a receiver-only dependent of a node the source invalidates, a peer's new
 * dependent of nodes the receiver holds unchanged, a peer's migration that removes nodes,
 * and a dependency left validated by nothing.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
    checkpointDatabase,
    CHECKPOINT_WORKING_PATH,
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
} = require("../src/generators/incremental_graph");
const {
    keepRetainedState,
    persistedShardIntegrity,
    readCommittedWriterState,
    retainedStateScope,
    serializeWriterState,
    takeRetainedState,
} = require("../src/generators/incremental_graph/journal_store");
const { readRetainedJournal } = require("./retained_journal_helper");
const { planSyncPublication } = require("../src/generators/incremental_graph/journal_publish");
const { bringInactiveReplicaUpToActive } = require("../src/generators/incremental_graph/journal_publish/replica_catch_up");
const { makeRootDatabase } = require("../src/generators/incremental_graph/database/root_database");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const {
    makeJournalAuthor,
    makeReplicaSource,
} = require("../src/generators/incremental_graph/journal");
const { fromMinutes } = require("../src/datetime/duration");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph/database");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { projectRetainedJournal, readRetainedReplayState, syncJournalReceiverFromHeld, syncJournalReceiverToSource } = require("./merge_rules_helpers");

jest.setTimeout(240000);

function hostCapabilities(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    return capabilities;
}

async function seedRemote(capabilities, remote, hostname) {
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "staged-seed-"));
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

async function graphOf(capabilities, db, world) {
    return await createIncrementalGraph(capabilities, db, [
        {
            output: "leaf(x)",
            inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(world[b[0]]) }),
            isDeterministic: false,
            hasSideEffects: false,
        },
        {
            output: "wrap(x)",
            inputs: ["leaf(x)"],
            computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
        {
            output: "pair(x)",
            inputs: ["wrap(x)", "leaf(x)"],
            computor: async (i) => ({ type: "entry_description", description: "pair " + String(i[0]?.description) + "/" + String(i[1]?.description) }),
            isDeterministic: true,
            hasSideEffects: false,
        },
    ]);
}

async function loweringMismatches(db) {
    const storage = db.getSchemaStorage();
    const fingerprint = db.getFingerprint();
    const localWriter = makeJournalAuthor(fingerprint);
    const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
    const committed = await readCommittedWriterState(storage.journal, fingerprint, true);
    if (committed instanceof Error) return ["committed: " + committed.message];
    const retained = await readRetainedJournal(storage.journal, committed);
    if (retained instanceof Error) return ["retained: " + retained.message];
    const projection = await projectRetainedJournal({
        source: makeReplicaSource(retained),
        localWriter,
        currentInputKeysOfNode: (k) => template(k) ?? [],
    });
    if (projection instanceof Error) return ["projection: " + projection.message];
    const operations = await planSyncPublication({
        target: storage,
        outcome: { records: [], projection, publication: { writerState: committed } },
    });
    const net = new Map();
    for (const op of operations) {
        const bucket = net.get(op.sublevel) ?? new Map();
        net.set(op.sublevel, bucket);
        bucket.set(JSON.stringify(op.key), { key: op.key, value: op.type === "put" ? op.value : undefined });
    }
    const out = [];
    for (const [sublevel, bucket] of net) {
        for (const { key, value } of bucket.values()) {
            const stored = await sublevel.get(key);
            const a = JSON.stringify(stored ?? null);
            const b = JSON.stringify(value ?? null);
            if (a !== b) out.push(`${String(key)}: stored ${a.slice(0, 200)} expected ${b.slice(0, 200)}`);
        }
    }
    return out;
}

function canon(value) {
    const skip = new Set(["localIndex", "lastAffected", "persistAffected", "shardDigests", "shardAccumulator", "currentInputKeysOfNode", "touched"]);
    const seen = (v) => {
        if (v instanceof Map) return [...v.entries()].map(([k, x]) => [seen(k), seen(x)]).sort((p, q) => JSON.stringify(p[0]) < JSON.stringify(q[0]) ? -1 : 1);
        if (v instanceof Set) return [...v].map(seen).map((x) => JSON.stringify(x)).sort();
        if (typeof v === "bigint") return String(v);
        if (typeof v === "function") return undefined;
        if (Array.isArray(v)) return v.map(seen);
        if (v !== null && typeof v === "object") {
            const o = {};
            for (const k of Object.keys(v).sort()) if (!skip.has(k)) o[k] = seen(v[k]);
            return o;
        }
        return v;
    };
    return JSON.stringify(seen(value));
}

/** Compare the in-memory registry copy with what the shards hold. */
async function memoryVsDisk(db) {
    const storage = db.getSchemaStorage();
    const fingerprint = db.getFingerprint();
    const committed = await readCommittedWriterState(storage.journal, fingerprint, true);
    if (committed instanceof Error) return ["committed: " + committed.message];
    const text = JSON.stringify(serializeWriterState(committed));
    const replica = db.currentReplicaName();
    const scope = retainedStateScope(await storage.global.get("version"), await storage.global.get(GRAPH_SCHEME_KEY));
    const memory = takeRetainedState(fingerprint, replica, scope, text, await persistedShardIntegrity(storage.journal));
    if (memory === undefined) return ["the process keeps no retained state for the committed cut"];
    keepRetainedState(fingerprint, replica, scope, text, memory);
    const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
    const disk = await readRetainedReplayState(storage.journal, {
        localWriter: makeJournalAuthor(fingerprint),
        currentInputKeysOfNode: (k) => template(k) ?? [],
    });
    if (disk === undefined || disk instanceof Error) return ["disk: " + String(disk)];
    const a = canon(memory);
    const b = canon(disk);
    if (a === b) return [];
    const ja = JSON.parse(a);
    const jb = JSON.parse(b);
    const diffs = [];
    for (const k of Object.keys(ja)) if (JSON.stringify(ja[k]) !== JSON.stringify(jb[k])) diffs.push("retained field differs: " + k);
    return diffs.length ? diffs : ["retained differs"];
}

function treeOf(dir) {
    const files = new Map();
    if (!fs.existsSync(dir)) return files;
    for (const entry of fs.readdirSync(dir, { recursive: true })) {
        const full = path.join(dir, String(entry));
        if (fs.statSync(full).isFile()) files.set(String(entry), fs.readFileSync(full, "utf8"));
    }
    return files;
}

/** What the last `catchUpMismatches` did, for scenarios that check which way it went. */
const catchUps = [];

/**
 * Bring the inactive replica up to the active one on a copy of the host's database, and
 * answer every key in which the two replicas then differ.
 *
 * @param {object} host
 * @returns {Promise<string[]>}
 */
async function catchUpMismatches(host) {
    const live = path.join(host.capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), "staged-catch-up-"));
    fs.cpSync(live, copy, { recursive: true });
    const db = await makeRootDatabase(host.capabilities, copy);
    try {
        const storage = db.getSchemaStorage();
        const fingerprint = db.getFingerprint();
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const currentInputKeysOfNode = (k) => template(k) ?? [];
        const retained = await readRetainedReplayState(storage.journal, {
            localWriter: makeJournalAuthor(fingerprint),
            currentInputKeysOfNode,
        });
        if (retained === undefined || retained instanceof Error) return ["retained: " + String(retained)];
        catchUps.push(await bringInactiveReplicaUpToActive({
            database: db, fingerprint, nodeKeyStrings: retained.heads.keys(), currentInputKeysOfNode,
        }));
        const contents = async (replica) => {
            const out = new Map();
            for await (const [key, value] of db.db.sublevel(replica, { valueEncoding: "utf8" }).iterator()) {
                out.set(String(key), String(value));
            }
            return out;
        };
        const active = await contents(db.currentReplicaName());
        const inactive = await contents(db.otherReplicaName());
        const out = [];
        for (const [key, value] of active) if (inactive.get(key) !== value) out.push("inactive replica differs at " + key);
        for (const key of inactive.keys()) if (!active.has(key)) out.push("inactive replica extra " + key);
        return out;
    } finally {
        await db.close();
        fs.rmSync(copy, { recursive: true, force: true });
    }
}

async function renderMismatches(capabilities, db) {
    await checkpointDatabase(capabilities, "review checkpoint", db);
    const work = treeOf(path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH, DATABASE_SUBPATH, "r"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "staged-full-"));
    await renderToFilesystem(capabilities, db, dir, db.currentReplicaName());
    const full = treeOf(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const out = [];
    for (const [k, v] of full) if (work.get(k) !== v) out.push("render differs at " + k);
    for (const k of work.keys()) if (!full.has(k)) out.push("render extra " + k);
    return out;
}


function makeHosts(n) {
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "staged-remote-")), "remote.git");
    const hosts = [];
    for (let h = 0; h < n; h += 1) {
        const name = "host-" + String.fromCharCode(97 + h);
        const capabilities = hostCapabilities(name, remote);
        capabilities.datetime.advanceByDuration(fromMinutes(h));
        hosts.push({ name, capabilities, world: { a: name + "0", b: name + "0", c: name + "0" } });
    }
    return { remote, hosts };
}
const runs = [];
const OPTIONS = () => ({
    journalSync: syncJournalReceiverToSource,
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: async (request) => {
        const r = await syncJournalReceiverFromHeld(request);
        runs.push(r === undefined ? "deferred" : r.changed ? { stats: r.stats, keys: request.held.requestCount() } : "unchanged");
        return r;
    },
});
async function setup(n) {
    const { remote, hosts } = makeHosts(n);
    await hosts[0].capabilities.git.call("init", "--bare", "--quiet", "--", remote);
    for (const host of hosts) await seedRemote(host.capabilities, remote, host.name);
    for (const host of hosts) {
        await withGraph(host, (g) => g.pull("leaf", [host.name]));
        try { await synchronizeNoLock(host.capabilities, OPTIONS()); } catch { /* peers not yet pushed */ }
    }
    for (const host of hosts) await synchronizeNoLock(host.capabilities, OPTIONS());
    return hosts;
}
async function withGraph(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(await graphOf(host.capabilities, db, host.world), db); } finally { await db.close(); }
}
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await synchronizeNoLock(host.capabilities, OPTIONS());
}
async function problemsOf(host) {
    const catchUp = await catchUpMismatches(host);
    const db = await getRootDatabase(host.capabilities);
    try {
        return [
            ...await loweringMismatches(db),
            ...await occurrenceProblems(db),
            ...await memoryVsDisk(db),
            ...await renderMismatches(host.capabilities, db),
            ...catchUp,
        ];
    } finally { await db.close(); }
}

/**
 * The held runs since the last reset: `deferred`, `unchanged`, or how the staging brought
 * the inactive replica up (`journal` from the records between the replicas, `whole` as a
 * whole copy).
 */
function stagedRuns() {
    return runs.map((run) => typeof run === "string" ? run : run.stats.catchUp.whole ? "whole" : "journal");
}
function defsOf(world) {
    return [
        { output: "leaf(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(world[b[0]]) }), isDeterministic: false, hasSideEffects: false },
        { output: "wrap(x)", inputs: ["leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }), isDeterministic: true, hasSideEffects: false },
        { output: "pair(x)", inputs: ["wrap(x)", "leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "pair " + String(i[0]?.description) + "/" + String(i[1]?.description) }), isDeterministic: true, hasSideEffects: false },
    ];
}
/** Run a migration on `host` that deletes the nodes whose argument is `deleteArg`. */
async function migrate(host, deleteArg) {
    let db = await getRootDatabase(host.capabilities);
    const v = await db.getSchemaStorage().global.get("version");
    await db.getSchemaStorage().global.put("version", "1");
    await db.close();
    db = await getRootDatabase(host.capabilities);
    try {
        await runMigration(host.capabilities, db, defsOf(host.world), async (storage) => {
            for await (const identifier of storage.listMaterializedNodes()) {
                const key = await storage.resolveNodeKey(identifier);
                if (deleteArg !== undefined && key && JSON.stringify(key.args) === JSON.stringify([deleteArg])) {
                    await storage.delete(identifier);
                } else {
                    await storage.keep(identifier);
                }
            }
        });
    } finally { await db.close(); }
    return v;
}
/** The occurrence index holds one entry per projected node, and no more. */
async function occurrenceProblems(db) {
    const storage = db.getSchemaStorage();
    const lookup = await storage.global.get("identifiers_keys_map");
    const out = [];
    let count = 0;
    for await (const key of storage.journal.keys()) { if (String(key).startsWith("occurrence|")) count++; }
    const present = Array.isArray(lookup) ? lookup.length : -1;
    if (count !== present) out.push(`occurrence entries ${count} but projected nodes ${present}`);
    return out;
}
const ORDINARY = { journalSync: syncJournalReceiverToSource, journalSourceIncorporated: isSourceSnapshotIncorporated };

/**
 * Run one scenario's final synchronization through the held path and, in a fresh copy of
 * the scenario, through the ordinary path, and answer both failures with fingerprints
 * and paths elided.
 *
 * @param {(hosts: Array<object>) => Promise<object>} prepare - Builds the scenario and
 *   answers the host whose synchronization is compared.
 */
async function bothPathFailures(prepare) {
    /** @type {Array<string>} */
    const failures = [];
    for (const options of [OPTIONS(), ORDINARY]) {
        const receiver = await prepare(await setup(2));
        receiver.capabilities.datetime.advanceByDuration(fromMinutes(1));
        try {
            await synchronizeNoLock(receiver.capabilities, options);
            failures.push("succeeded");
        } catch (error) {
            failures.push(String(error).replace(/[a-z]{16}/g, "W").replace(/\/tmp\/\S*/g, "P"));
        }
    }
    return failures;
}

describe("the held path answers a damaged receiver as the ordinary path does", () => {
    test("a receiver which lost the last record of its own writer", async () => {
        const [held, ordinary] = await bothPathFailures(async ([S, R]) => {
            await withGraph(S, (g) => g.pull("wrap", ["a"]));
            await sync(S);
            await withGraph(R, (g) => g.pull("wrap", ["b"]));
            await sync(R);
            const db = await getRootDatabase(R.capabilities);
            try {
                const prefix = "record|" + db.getFingerprint() + "|";
                const own = [];
                for await (const key of db.getSchemaStorage().journal.keys()) {
                    if (String(key).startsWith(prefix)) own.push(String(key));
                }
                own.sort();
                await db.getSchemaStorage().journal.del(own[own.length - 1]);
            } finally {
                await db.close();
            }
            await withGraph(S, (g) => g.pull("wrap", ["c"]));
            await sync(S);
            return R;
        });
        expect(ordinary).not.toBe("succeeded");
        expect(held).toBe(ordinary);
    });

    test("a receiver restored from an older copy of its own database", async () => {
        const [held, ordinary] = await bothPathFailures(async ([S, R]) => {
            const live = path.join(R.capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
            const backup = fs.mkdtempSync(path.join(os.tmpdir(), "staged-backup-"));
            fs.cpSync(live, backup, { recursive: true });
            await withGraph(R, (g) => g.pull("wrap", ["b"]));
            await sync(R);
            await sync(S);
            fs.rmSync(live, { recursive: true, force: true });
            fs.cpSync(backup, live, { recursive: true });
            fs.rmSync(backup, { recursive: true, force: true });
            return R;
        });
        // Whatever the ordinary path makes of the restored receiver, the held path makes the same.
        expect(held).toBe(ordinary);
    });
});

describe("staged synchronization scenarios", () => {
    test("a receiver-only dependent of a node the source invalidates becomes stale", async () => {
        const [S, R] = await setup(2);
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);
        await sync(R);
        await withGraph(R, (g) => g.pull("pair", ["a"]));
        await sync(R);
        expect(await problemsOf(R)).toEqual([]);
        S.world.a = "changed";
        await withGraph(S, (g) => g.invalidate("leaf", ["a"]));
        await sync(S);
        runs.length = 0;
        await sync(R);
        // The receiver's inactive replica was the one its previous synchronization left,
        // so it was brought up from the Journal records between the two replicas.
        expect(stagedRuns()).toEqual(["journal"]);
        expect(await problemsOf(R)).toEqual([]);
        expect(catchUps[catchUps.length - 1].whole).toBe(false);
        // The source then imports the receiver's normalization.
        await sync(S);
        expect(await problemsOf(S)).toEqual([]);
    });

    test("a peer's new dependent of nodes the receiver holds unchanged is validated against them", async () => {
        const [S, R] = await setup(2);
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);
        await sync(R);
        await withGraph(R, (g) => g.pull("pair", ["a"]));
        await sync(R);
        runs.length = 0;
        await sync(S);
        expect(stagedRuns().some((run) => run === "journal" || run === "whole")).toBe(true);
        expect(await problemsOf(S)).toEqual([]);
    });

    test("a peer's migration that removes nodes the receiver holds dependents of", async () => {
        const [S, R] = await setup(2);
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);
        await sync(R);
        await withGraph(R, (g) => g.pull("pair", ["a"]));
        await sync(R);
        await sync(S);
        await migrate(R, undefined);
        await migrate(S, "a");
        await sync(S);
        runs.length = 0;
        await sync(R);
        expect(stagedRuns().some((run) => run === "journal" || run === "whole")).toBe(true);
        expect(await problemsOf(R)).toEqual([]);
    });

    test("a peer's invalidation that leaves a dependency validated by nothing", async () => {
        const [S, R] = await setup(2);
        await withGraph(S, (g) => g.pull("wrap", ["a"]));
        await sync(S);
        await sync(R);
        // The source recomputes `leaf(a)` to a new value and leaves `wrap(a)`, the only
        // dependent that validated against it, outdated.
        S.world.a = "changed";
        await withGraph(S, async (g) => { await g.invalidate("leaf", ["a"]); await g.pull("leaf", ["a"]); });
        await sync(S);
        runs.length = 0;
        await sync(R);
        expect(stagedRuns().some((run) => run === "journal" || run === "whole")).toBe(true);
        expect(await problemsOf(R)).toEqual([]);
    });
});

/**
 * What a process that starts now reads from the persisted retained summary.
 *
 * @param {object} host
 * @returns {Promise<string>}
 */
async function freshProcessRead(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const storage = db.getSchemaStorage();
        const fingerprint = db.getFingerprint();
        const committed = await readCommittedWriterState(storage.journal, fingerprint, true);
        if (committed instanceof Error) return "ERROR " + committed.message;
        const scope = retainedStateScope(await storage.global.get("version"), await storage.global.get(GRAPH_SCHEME_KEY));
        // A new process holds no copy; taking it with no integrity drops it.
        takeRetainedState(fingerprint, db.currentReplicaName(), scope, JSON.stringify(serializeWriterState(committed)), undefined);
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const disk = await readRetainedReplayState(storage.journal, {
            localWriter: makeJournalAuthor(fingerprint),
            currentInputKeysOfNode: (k) => template(k) ?? [],
        });
        return disk instanceof Error ? "ERROR " + disk.message : disk === undefined ? "absent" : "loads";
    } finally {
        await db.close();
    }
}

describe("the process's retained state after a replica is rebuilt to the same committed state", () => {
    /**
     * Delete and re-create a node, then rebuild the replica twice by migrations that keep
     * every node, so the committed writer state is unchanged but the shards are rebuilt.
     *
     * @param {object} host
     */
    async function rebuildToTheSameState(host) {
        await withGraph(host, (g) => g.pull("pair", ["a"]));
        await migrate(host, "a");
        await withGraph(host, (g) => g.pull("pair", ["a"]));
        await migrate(host, undefined);
        await migrate(host, undefined);
    }

    test("is not reused by the next local publication", async () => {
        const [, R] = await setup(2);
        await rebuildToTheSameState(R);
        await withGraph(R, (g) => g.pull("wrap", ["b"]));
        expect(await freshProcessRead(R)).toBe("loads");
        await withGraph(R, (g) => g.pull("wrap", ["c"]));
        expect(await freshProcessRead(R)).toBe("loads");
    });

    test("is not reused by the next staged synchronization", async () => {
        const [S, R] = await setup(2);
        await rebuildToTheSameState(R);
        await withGraph(S, (g) => g.pull("wrap", ["b"]));
        await sync(S);
        runs.length = 0;
        await sync(R);
        expect(stagedRuns().some((run) => run === "journal" || run === "whole")).toBe(true);
        expect(await freshProcessRead(R)).toBe("loads");
        await sync(R);
    });
});
