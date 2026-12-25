/**
 * A checkpoint renders only the keys the Journal records since the last checkpoint reach.
 *
 * `render/incremental.js` keeps no list of changed keys: a checkpoint whose work tree is
 * still at the commit the last checkpoint made reads the Journal records between the
 * rendered committed writer state and the current one, and renders the keys they reach
 * (`journal_publish/render_changes.js`). These tests check that the incremental render
 * leaves exactly the tree a full render would, that what it examines does not grow with
 * the graph, and that the cases it cannot vouch for fall back to the full render.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const {
    checkpointDatabase,
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    getRootDatabase,
    LIVE_DATABASE_WORKING_PATH,
    renderToFilesystem,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubDatetime, stubLogger } = require("./stubs");

jest.setTimeout(60000);

function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    return capabilities;
}

/** @param {string} dir @returns {Map<string, string>} */
function treeOf(dir) {
    const files = new Map();
    for (const entry of fs.readdirSync(dir, { recursive: true })) {
        const full = path.join(dir, String(entry));
        if (fs.statSync(full).isFile()) files.set(String(entry), fs.readFileSync(full, "utf8"));
    }
    return files;
}

/** The rendered tree of the checkpoint work tree. */
function renderedTree(capabilities) {
    return treeOf(path.join(
        capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH, DATABASE_SUBPATH, "r"
    ));
}

/** What a full render of the active replica writes into a fresh directory. */
async function fullRenderOf(capabilities, db) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "full-render-"));
    await renderToFilesystem(capabilities, db, dir, db.currentReplicaName());
    const tree = treeOf(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    return tree;
}

/** How many keys the last incremental checkpoint render examined, if it was incremental. */
function lastIncrementalCount(capabilities) {
    const calls = capabilities.logger.logDebug.mock.calls.filter(
        ([, message]) => message === "Rendered only the changed keys for checkpoint"
    );
    const last = calls[calls.length - 1];
    return last === undefined ? undefined : last[0].rendered;
}

/** The last incremental checkpoint render's logged counts, if it was incremental. */
function lastIncrementalRun(capabilities) {
    const calls = capabilities.logger.logDebug.mock.calls.filter(
        ([, message]) => message === "Rendered only the changed keys for checkpoint"
    );
    const last = calls[calls.length - 1];
    return last === undefined ? undefined : last[0];
}

/** A two-level graph: `wrap(x)` reads `leaf(x)`. */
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
 * A Journal database with `n` wrapped nodes, and its graph.
 * @param {number} n
 */
async function seeded(capabilities, n) {
    const db = await getRootDatabase(capabilities);
    const graph = await makeGraph(capabilities, db);
    for (let i = 0; i < n; i += 1) {
        await graph.pull("wrap", ["e" + String(i)]);
    }
    return { db, graph };
}

/** The live database's raw LevelDB, for writes an older build or a bypass would make. */
function rawLevel(capabilities) {
    return capabilities.levelDatabase.initialize(
        path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
    );
}

describe("incremental checkpoint render", () => {
    test("renders only what the new records reach, the same at every size, and leaves the full render's tree", async () => {
        /** @type {Array<{changed: number, idle: number}>} */
        const counts = [];
        for (const size of [8, 64]) {
            const capabilities = getTestCapabilities();
            const { db, graph } = await seeded(capabilities, size);
            try {
                await checkpointDatabase(capabilities, "first", db);
                expect(lastIncrementalCount(capabilities)).toBeUndefined();

                await graph.pull("wrap", ["new-1"]);
                await graph.pull("wrap", ["new-2"]);
                await checkpointDatabase(capabilities, "second", db);
                const changed = lastIncrementalCount(capabilities);
                expect(changed).toBeDefined();
                expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

                // No new record: only the single keys are looked at, and the tree is unchanged.
                await checkpointDatabase(capabilities, "third", db);
                const idle = lastIncrementalCount(capabilities);
                expect(idle).toBe(4);
                expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
                counts.push({ changed, idle });
            } finally {
                await db.close();
            }
        }
        expect(counts[1]).toEqual(counts[0]);
    });

    test("a dependent reached only through the closure is rendered, before and after a reopen", async () => {
        const capabilities = getTestCapabilities();
        let { db, graph } = await seeded(capabilities, 4);
        try {
            await checkpointDatabase(capabilities, "first", db);
            // Invalidating a leaf records only the leaf; its dependent's rows change too.
            capabilities.logger.logDebug.mockClear();
            await graph.invalidate("leaf", ["e0"]);
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalRun(capabilities)?.nodes).toBeGreaterThanOrEqual(2);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

            await graph.pull("wrap", ["e0"]);
            await checkpointDatabase(capabilities, "third", db);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

            // Another process invalidates; this one holds no retained state and reads it.
            await db.close();
            db = await getRootDatabase(capabilities);
            graph = await makeGraph(capabilities, db);
            await graph.invalidate("leaf", ["e1"]);
            await db.close();
            db = await getRootDatabase(capabilities);
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "fourth", db);
            expect(lastIncrementalRun(capabilities)?.nodes).toBeGreaterThanOrEqual(2);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("the identifier map and allocator index, which an allocation rewrites without a record, are rendered", async () => {
        const capabilities = getTestCapabilities();
        const { db } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            const storage = db.getSchemaStorage();
            await storage.batch([storage.global.putOp("last_node_index", 4242)]);
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBe(4);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a reopened database continues incrementally, and a cleared replica is not saved over the checkpoint", async () => {
        const capabilities = getTestCapabilities();
        let { db } = await seeded(capabilities, 5);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db.close();
            db = await getRootDatabase(capabilities);
            const graph = await makeGraph(capabilities, db);
            await graph.pull("wrap", ["after-reopen"]);
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeDefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

            capabilities.logger.logDebug.mockClear();
            await db.clearReplicaStorage(db.currentReplicaName());
            await db._rawPut('!x!!values!{"head":"event","args":["only"]}', { index: 2 });
            const saved = renderedTree(capabilities);
            await expect(checkpointDatabase(capabilities, "third", db)).rejects.toThrow("an older copy");
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(saved);
        } finally {
            await db.close();
        }
    });

    test("a work tree at another commit falls back to the full render", async () => {
        const capabilities = getTestCapabilities();
        const { db, graph } = await seeded(capabilities, 5);
        try {
            await checkpointDatabase(capabilities, "first", db);
            const workDir = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
            await capabilities.git.call(
                "-C", workDir, "-c", "user.name=v", "-c", "user.email=v",
                "commit", "--quiet", "--allow-empty", "-m", "someone else"
            );
            capabilities.logger.logDebug.mockClear();
            await graph.pull("wrap", ["moved"]);
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a database with no Journal state is rendered in full", async () => {
        const capabilities = getTestCapabilities();
        const db = await getRootDatabase(capabilities);
        try {
            await db._rawPut('!x!!values!{"head":"event","args":["e0"]}', { index: 0 });
            await checkpointDatabase(capabilities, "first", db);
            await db._rawPut('!x!!values!{"head":"event","args":["e1"]}', { index: 1 });
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });
});

describe("the rendered tree must be the projection of a prefix of the current Journal", () => {
    test("the database holds no commit id of the checkpoint repository", async () => {
        const capabilities = getTestCapabilities();
        const { db, graph } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await graph.pull("wrap", ["second"]);
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeDefined();
            const workDir = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
            const { stdout } = await capabilities.git.call("-C", workDir, "rev-list", "--all");
            const commits = stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
            expect(commits.length).toBeGreaterThan(1);
            for await (const [key, value] of db.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
                for (const commit of commits) {
                    expect(String(key)).not.toContain(commit);
                    expect(String(value)).not.toContain(commit);
                    expect(String(value)).not.toContain(commit.slice(0, 12));
                }
            }
        } finally {
            await db.close();
        }
    });

    test("a changed version, graph scheme or fingerprint makes the next checkpoint a full one", async () => {
        const capabilities = getTestCapabilities();
        const { db } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db.schemaStorageForReplica(db.currentReplicaName()).global.put("version", "0.0.0-other");
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a Journal whose record at the rendered frontier was rewritten is not saved over the checkpoint", async () => {
        const capabilities = getTestCapabilities();
        let { db } = await seeded(capabilities, 3);
        await checkpointDatabase(capabilities, "first", db);
        const replica = db.currentReplicaName();
        await db.close();

        // Another history: every record the rendered frontier names now holds other bytes.
        const level = rawLevel(capabilities);
        await level.open();
        const prefix = "!" + replica + "!!journal!record|";
        const rewritten = [];
        for await (const key of level.keys({ keyEncoding: "utf8", gte: prefix, lt: prefix + "\uffff" })) {
            rewritten.push(String(key));
        }
        expect(rewritten.length).toBeGreaterThan(0);
        for (const key of rewritten) {
            await level.put(key, "a record of another history", { keyEncoding: "utf8", valueEncoding: "utf8" });
        }
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            capabilities.logger.logDebug.mockClear();
            const saved = renderedTree(capabilities);
            await expect(checkpointDatabase(capabilities, "second", db)).rejects.toThrow("an older copy");
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(saved);
        } finally {
            await db.close();
        }
    });

    test("a publication an older build made, without this build's hook, is rendered incrementally and exactly", async () => {
        const capabilities = getTestCapabilities();
        let { db } = await seeded(capabilities, 4);
        await checkpointDatabase(capabilities, "first", db);
        await db.close();

        // An older build of the same version publishes through its own database handle.
        // Its writes extend the Journal, which is all a checkpoint reads.
        db = await getRootDatabase(capabilities);
        const graph = await makeGraph(capabilities, db);
        await graph.pull("wrap", ["older"]);
        await db.close();

        db = await getRootDatabase(capabilities);
        try {
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeDefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a database restored from an older copy is not saved over the newer checkpoint", async () => {
        const capabilities = getTestCapabilities();
        const live = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), "render-copy-"));
        let { db } = await seeded(capabilities, 3);
        await checkpointDatabase(capabilities, "first", db);
        await db.close();
        fs.cpSync(live, copy, { recursive: true });

        db = await getRootDatabase(capabilities);
        const graph = await makeGraph(capabilities, db);
        await graph.pull("wrap", ["later"]);
        await checkpointDatabase(capabilities, "second", db);
        await db.close();

        // The copy's half of the base names the first render, while the repository's
        // names the second; only the tokens tell the two apart.
        fs.rmSync(live, { recursive: true, force: true });
        fs.cpSync(copy, live, { recursive: true });
        fs.rmSync(copy, { recursive: true, force: true });
        db = await getRootDatabase(capabilities);
        try {
            capabilities.logger.logDebug.mockClear();
            const saved = renderedTree(capabilities);
            await expect(checkpointDatabase(capabilities, "third", db)).rejects.toThrow("an older copy");
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(saved);
        } finally {
            await db.close();
        }
    });

    test("an older build's replica switch is rendered in full", async () => {
        const capabilities = getTestCapabilities();
        let { db } = await seeded(capabilities, 3);
        await checkpointDatabase(capabilities, "first", db);
        const before = db.currentReplicaName();
        const after = before === "x" ? "y" : "x";
        await db.close();

        // An older build stages the other replica as a copy plus one new value and moves
        // the replica pointer, all without the hook.
        const level = rawLevel(capabilities);
        await level.open();
        const copies = [];
        for await (const [key, value] of level.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
            if (String(key).startsWith("!" + before + "!")) copies.push(["!" + after + "!" + String(key).slice(3), value]);
        }
        for (const [key, value] of copies) await level.put(key, value, { keyEncoding: "utf8", valueEncoding: "utf8" });
        await level.put("!" + after + '!!values!{"head":"event","args":["older"]}', JSON.stringify({ index: "older" }), { valueEncoding: "utf8" });
        await level.sublevel("_meta", { valueEncoding: "json" }).put("current_replica", after);
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            expect(db.currentReplicaName()).toBe(after);
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a write during the render leaves no base, so the next checkpoint is a full one", async () => {
        const capabilities = getTestCapabilities();
        const { db, graph } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            // A publication that lands between the render and the record of its base.
            const git = capabilities.git;
            const wrapped = Object.create(git);
            let published = false;
            wrapped.call = async (/** @type {Array<string>} */ ...args) => {
                const result = await git.call(...args);
                if (args.includes("commit") && !published) {
                    published = true;
                    await graph.pull("wrap", ["during"]);
                }
                return result;
            };
            capabilities.git = wrapped;
            await graph.pull("wrap", ["before"]);
            await checkpointDatabase(capabilities, "second", db);
            capabilities.git = git;
            expect(await db._renderBase()).toBeUndefined();

            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "third", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });
});

describe("a range clear or a replica switch leaves the next checkpoint exact", () => {
    test("a sublevel clear of the rendered replica makes the next checkpoint a full one", async () => {
        const capabilities = getTestCapabilities();
        const { db } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            expect([...renderedTree(capabilities).keys()].some((key) => key.startsWith("valid"))).toBe(true);
            // A clear does not pass through the write hook, as `rebuildMergedValidity`'s does not.
            await db.schemaStorageForReplica(db.currentReplicaName()).valid.clear();
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
            expect([...renderedTree(capabilities).keys()].some((key) => key.startsWith("valid"))).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a clear of the inactive replica between two switches is not missed", async () => {
        const capabilities = getTestCapabilities();
        const { db } = await seeded(capabilities, 3);
        try {
            const active = db.currentReplicaName();
            const other = db.otherReplicaName();
            await checkpointDatabase(capabilities, "first", db);
            await db.setCurrentReplicaPointer(other);
            await db.schemaStorageForReplica(active).valid.clear();
            await db.setCurrentReplicaPointer(active);
            await checkpointDatabase(capabilities, "second", db);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a replica switch makes the next checkpoint render in full", async () => {
        const capabilities = getTestCapabilities();
        const { db } = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db.copyWholeReplica(db.currentReplicaName(), db.otherReplicaName());
            await db._rawPut("!" + db.otherReplicaName() + '!!values!{"head":"event","args":["only-in-other"]}', { index: 9 });
            await db.setCurrentReplicaPointer(db.otherReplicaName());
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });
});
