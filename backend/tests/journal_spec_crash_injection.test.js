/**
 * Journal spec check: crash injection at every durable write of a staged synchronization,
 * a reset and a Journal-aware migration.
 *
 * Rules:
 * - `$id-6158827469032147` and `database-lifecycle.md` §2: a crash during a supported
 *   transition leaves a valid lifecycle state.
 * - `incremental-graph-journal-locking.md` §Fundamental publication invariant: at every
 *   committed boundary the persisted graph equals project(retained Journal).
 * - `incremental-graph-journal-sync.md` §Atomic publication and
 *   `incremental-graph-journal-reset.md`: the receiver exposes either its old state or the
 *   synchronized (reset) one, never a split.
 * - `incremental-graph-journal-testing.md` §Lifecycle fault-model tests: injected process
 *   crashes at publication/cutover boundaries expose only permitted states.
 *
 * A two-host world is built once per operation. The receiver's operation is run uninterrupted to
 * learn its durable writes and its final state. Then, for every write index N, the
 * receiver's directory and the shared remote are restored, the synchronization is rerun,
 * and the process "dies" at write N: that write and every later one fail. The test reopens
 * the database and requires a valid state equal to the old one or the final one, and then
 * requires a retried synchronization to reach exactly the final state.
 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const {
    getRootDatabase,
    GRAPH_SCHEME_KEY,
    parseGraphScheme,
    synchronizeNoLock,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph,
    isSourceSnapshotIncorporated,
} = require("../src/generators/incremental_graph");
const { makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { resetJournalReceiverToSnapshot, syncJournalReceiverFromHeld, syncJournalReceiverToSource, verifyTargetReplica } = require("./merge_rules_helpers");
const { fromMinutes } = require("../src/datetime/duration");
const { runMigration } = require("../src/generators/incremental_graph/migration_runner");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(600000);

const OPTIONS = () => ({
    journalSync: syncJournalReceiverToSource,
    journalSourceIncorporated: isSourceSnapshotIncorporated,
    journalSyncFromHeld: syncJournalReceiverFromHeld,
});

/**
 * @param {string} hostname
 * @param {string} remote
 */
function hostCapabilities(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    return capabilities;
}

/**
 * @param {*} capabilities
 * @param {string} remote
 * @param {string} hostname
 */
async function seedRemote(capabilities, remote, hostname) {
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "crash-seed-"));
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

/**
 * @param {*} capabilities
 * @param {*} db
 * @param {Record<string, string>} world
 */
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

/**
 * Every durable write the receiver's LevelDB is asked for passes through this switch.
 * When armed at N, write N and every write after it fail, as if the process had died.
 */
function installCrashSwitch(capabilities) {
    const control = { counting: false, count: 0, crashAt: Infinity };
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (...args) => {
                if (control.counting) {
                    control.count += 1;
                    if (control.count >= control.crashAt) {
                        return Promise.reject(new Error("injected crash"));
                    }
                }
                return original(...args);
            };
        }
        return level;
    };
    return control;
}

/**
 * @param {*} host
 * @param {(graph: *) => Promise<unknown>} fn
 */
async function withGraph(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(await graphOf(host.capabilities, db, host.world)); } finally { await db.close(); }
}

/**
 * @param {*} host
 */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await synchronizeNoLock(host.capabilities, OPTIONS());
}

/**
 * The active replica's name and every key/value it holds, and the inactive one's.
 * @param {*} host
 * @returns {Promise<{active: string, contents: Map<string, string>, check: string | undefined}>}
 */
async function stateOf(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        const active = db.currentReplicaName();
        const contents = new Map();
        for await (const [key, value] of db.db.sublevel(active, { valueEncoding: "utf8" }).iterator()) {
            contents.set(String(key), String(value));
        }
        let check;
        try {
            const author = makeJournalAuthor(db.getFingerprint());
            if (author instanceof Error) throw author;
            const graphScheme = parseGraphScheme(await db.getSchemaStorage().global.get(GRAPH_SCHEME_KEY));
            await verifyTargetReplica(db.getSchemaStorage(), db.getActiveIdentifierLookup(), graphScheme, author, "active");
        } catch (error) {
            check = String(error && error.message ? error.message : error);
        }
        return { active, contents, check };
    } finally {
        await db.close();
    }
}

/**
 * Differences between two replica states, for a readable failure.
 * @param {{active: string, contents: Map<string, string>}} a
 * @param {{active: string, contents: Map<string, string>}} b
 * @returns {string[]}
 */
function differences(a, b) {
    const out = [];
    if (a.active !== b.active) out.push("active replica " + a.active + " vs " + b.active);
    for (const [k, v] of a.contents) if (b.contents.get(k) !== v) out.push("differs at " + k);
    for (const k of b.contents.keys()) if (!a.contents.has(k)) out.push("missing " + k);
    return out.slice(0, 5);
}

/**
 * @param {string} from
 * @param {string} to
 */
function replaceDirectory(from, to) {
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true });
}

/**
 * Build a two-host world in which the receiver's next synchronization stages a real
 * change: the source changed a leaf the receiver's own dependent reads.
 */
async function buildWorld() {
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crash-remote-")), "remote.git");
    const S = { name: "host-a", world: { a: "a0" } };
    const R = { name: "host-b", world: { a: "b0" } };
    S.capabilities = hostCapabilities(S.name, remote);
    R.capabilities = hostCapabilities(R.name, remote);
    R.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await S.capabilities.git.call("init", "--bare", "--quiet", "--", remote);
    for (const host of [S, R]) await seedRemote(host.capabilities, remote, host.name);
    for (const host of [S, R]) {
        await withGraph(host, (g) => g.pull("leaf", [host.name]));
        try { await synchronizeNoLock(host.capabilities, OPTIONS()); } catch { /* peer not yet pushed */ }
    }
    for (const host of [S, R]) await synchronizeNoLock(host.capabilities, OPTIONS());

    await withGraph(S, (g) => g.pull("wrap", ["a"]));
    await sync(S);
    await sync(R);
    await withGraph(R, (g) => g.pull("pair", ["a"]));
    await sync(R);
    S.world.a = "changed";
    await withGraph(S, (g) => g.invalidate("leaf", ["a"]));
    await sync(S);
    return { remote, S, R };
}

/**
 * @param {*} host
 */
async function reset(host, sourceName) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await synchronizeNoLock(host.capabilities, {
        ...OPTIONS(),
        resetToHostname: sourceName,
        journalReset: resetJournalReceiverToSnapshot,
    });
}

/**
 * Mark the stored version as an older one, so the next migration runs a real cutover.
 * @param {*} host
 */
async function markOlderVersion(host) {
    const db = await getRootDatabase(host.capabilities);
    try { await db.getSchemaStorage().global.put("version", "1"); } finally { await db.close(); }
}

/**
 * Migrate, deleting every node whose argument is `a` and keeping the rest.
 * @param {*} host
 */
async function migrateDeletingA(host) {
    const db = await getRootDatabase(host.capabilities);
    try {
        await runMigration(host.capabilities, db, [
            { output: "leaf(x)", inputs: [], computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + b[0] + "=" + String(host.world[b[0]]) }), isDeterministic: false, hasSideEffects: false },
            { output: "wrap(x)", inputs: ["leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }), isDeterministic: true, hasSideEffects: false },
            { output: "pair(x)", inputs: ["wrap(x)", "leaf(x)"], computor: async (i) => ({ type: "entry_description", description: "pair " + String(i[0]?.description) + "/" + String(i[1]?.description) }), isDeterministic: true, hasSideEffects: false },
        ], async (storage) => {
            for await (const identifier of storage.listMaterializedNodes()) {
                const key = await storage.resolveNodeKey(identifier);
                if (key && JSON.stringify(key.args) === JSON.stringify(["a"])) {
                    await storage.delete(identifier);
                } else {
                    await storage.keep(identifier);
                }
            }
        });
    } finally { await db.close(); }
}

describe("Journal spec: crash injection", () => {
    test.each([
        ["a staged synchronization", async () => {}, (R) => sync(R)],
        ["a reset to the peer", async () => {}, (R, S) => reset(R, S.name)],
        ["a Journal-aware migration", (R) => markOlderVersion(R), (R) => migrateDeletingA(R)],
    ])("every crash point of %s leaves the old or the final state, and a retry reaches the final state", async (_label, prepare, operation) => {
        const { remote, S, R } = await buildWorld();
        await prepare(R);
        const control = installCrashSwitch(R.capabilities);
        const hostDir = path.dirname(R.capabilities.environment.workingDirectory());
        const saved = fs.mkdtempSync(path.join(os.tmpdir(), "crash-saved-"));
        replaceDirectory(hostDir, path.join(saved, "host"));
        replaceDirectory(path.dirname(remote), path.join(saved, "remote"));
        const restore = () => {
            replaceDirectory(path.join(saved, "host"), hostDir);
            replaceDirectory(path.join(saved, "remote"), path.dirname(remote));
        };
        const clock = R.capabilities.datetime.getCurrentDateTime();
        const resetClock = () => R.capabilities.datetime.setDateTime(clock);

        const before = await stateOf(R);
        expect(before.check).toBeUndefined();

        control.counting = true;
        control.count = 0;
        control.crashAt = Infinity;
        await operation(R, S);
        control.counting = false;
        const writes = control.count;
        const after = await stateOf(R);
        expect(after.check).toBeUndefined();
        expect(differences(after, before)).not.toEqual([]);
        expect(writes).toBeGreaterThan(1);

        const failures = [];
        for (let crashAt = 1; crashAt <= writes; crashAt++) {
            restore();
            resetClock();
            control.count = 0;
            control.crashAt = crashAt;
            control.counting = true;
            let crashed = false;
            try {
                await operation(R, S);
            } catch {
                crashed = true;
            }
            control.counting = false;
            control.crashAt = Infinity;
            if (!crashed) {
                failures.push("crash at write " + crashAt + " of " + writes + " was not reported");
            }

            const crashedState = await stateOf(R);
            if (crashedState.check !== undefined) {
                failures.push("crash at write " + crashAt + ": " + crashedState.check);
            }
            const isOld = differences(crashedState, before).length === 0;
            const isFinal = differences(crashedState, after).length === 0;
            if (!isOld && !isFinal) {
                failures.push("crash at write " + crashAt + " exposed an intermediate state: " +
                    differences(crashedState, before).join("; "));
            }

            resetClock();
            await operation(R, S);
            const retried = await stateOf(R);
            if (retried.check !== undefined) {
                failures.push("retry after write " + crashAt + ": " + retried.check);
            }
            // Repeating an operation whose cutover had already happened may write the same
            // contents into the other replica.
            const sameAsFinal = differences(isFinal ? { ...retried, active: after.active } : retried, after);
            if (sameAsFinal.length !== 0) {
                failures.push("retry after write " + crashAt + " differs from the uninterrupted run: " + sameAsFinal.join("; "));
            }
        }
        fs.rmSync(saved, { recursive: true, force: true });
        expect(failures).toEqual([]);
    });
});
