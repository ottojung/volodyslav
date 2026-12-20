/**
 * A checkpoint renders only the keys written since the last checkpoint.
 *
 * `render/incremental.js` records every replica key a write touches, atomically with the
 * write, and a checkpoint whose work tree is still at the commit the last checkpoint made
 * renders only those keys. These tests check that the incremental render leaves exactly
 * the tree a full render would, that it examines only the changed keys, and that the
 * cases it cannot vouch for fall back to the full render.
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

/** @param {number} n */
async function seeded(capabilities, n) {
    const db = await getRootDatabase(capabilities);
    for (let i = 0; i < n; i += 1) {
        await db._rawPut(`!x!!values!{"head":"event","args":["e${i}"]}`, { index: i });
    }
    return db;
}

describe("incremental checkpoint render", () => {
    test("renders only the changed keys and leaves the tree a full render would", async () => {
        for (const size of [10, 200]) {
            const capabilities = getTestCapabilities();
            const db = await seeded(capabilities, size);
            try {
                await checkpointDatabase(capabilities, "first", db);
                expect(lastIncrementalCount(capabilities)).toBeUndefined();

                await db._rawPut('!x!!values!{"head":"event","args":["e1"]}', { index: "changed" });
                await db._rawDel('!x!!values!{"head":"event","args":["e2"]}');
                await db._rawPut('!x!!values!{"head":"event","args":["new"]}', { index: "new" });
                await checkpointDatabase(capabilities, "second", db);

                expect(lastIncrementalCount(capabilities)).toBe(3);
                expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

                // Nothing written: nothing examined, and the tree is unchanged.
                await checkpointDatabase(capabilities, "third", db);
                expect(lastIncrementalCount(capabilities)).toBe(0);
                expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
            } finally {
                await db.close();
            }
        }
    });

    test("writes through every storage interface are recorded", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            const storage = db.getSchemaStorage();
            await storage.batch([storage.global.putOp("last_node_index", 42)]);
            await storage.global.put("some_marker", "written directly");
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBe(2);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a cleared replica and a reopened database fall back or continue correctly", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 5);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db.close();
            db = await getRootDatabase(capabilities);
            await db._rawPut('!x!!values!{"head":"event","args":["after-reopen"]}', { index: 1 });
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBe(1);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));

            capabilities.logger.logDebug.mockClear();
            await db.clearReplicaStorage(db.currentReplicaName());
            await db._rawPut('!x!!values!{"head":"event","args":["only"]}', { index: 2 });
            await checkpointDatabase(capabilities, "third", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a work tree at another commit falls back to the full render", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 5);
        try {
            await checkpointDatabase(capabilities, "first", db);
            const workDir = path.join(capabilities.environment.workingDirectory(), CHECKPOINT_WORKING_PATH);
            await capabilities.git.call(
                "-C", workDir, "-c", "user.name=v", "-c", "user.email=v",
                "commit", "--quiet", "--allow-empty", "-m", "someone else"
            );
            capabilities.logger.logDebug.mockClear();
            await db._rawPut('!x!!values!{"head":"event","args":["e0"]}', { index: "moved" });
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });
});

describe("the render base stores no transport locator, and notices writes it did not see", () => {
    test("the database holds no commit id of the checkpoint repository", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db._rawPut('!x!!values!{"head":"event","args":["e0"]}', { index: "second" });
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBe(1);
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

    test("a Journal state written without the hook makes the next checkpoint a full one", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 3);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        await db.close();

        // An older build writes the replica without recording the keys it changed.
        const level = capabilities.levelDatabase.initialize(
            path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
        );
        await level.open();
        await level.put("!x!!journal!state", "a state an older build published", { valueEncoding: "utf8" });
        await level.put('!x!!values!{"head":"event","args":["older"]}', JSON.stringify({ index: "older" }), { valueEncoding: "utf8" });
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("unrecorded writes are noticed even when this build publishes before its next checkpoint", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 3);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        await db.close();

        // An older build publishes without recording the keys it changed.
        const level = capabilities.levelDatabase.initialize(
            path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
        );
        await level.open();
        await level.put("!x!!journal!state", "a state an older build published", { valueEncoding: "utf8" });
        await level.put('!x!!values!{"head":"event","args":["older"]}', JSON.stringify({ index: "older" }), { valueEncoding: "utf8" });
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            // This build publishes once, which records the Journal state key, and only
            // then checkpoints.
            await db._rawPut("!x!!journal!state", "a state this build published");
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("an older build's writes after this build's own unrendered publication are rendered", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 3);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        // This build publishes once and stops before its next checkpoint, so the change
        // log already records the Journal state key.
        await db._rawPut("!x!!journal!state", "a state this build published");
        await db.close();

        // Rolled back: an older build publishes without recording the keys it changed.
        const level = capabilities.levelDatabase.initialize(
            path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
        );
        await level.open();
        await level.put("!x!!journal!state", "a state an older build published", { valueEncoding: "utf8" });
        await level.put('!x!!values!{"head":"event","args":["older"]}', JSON.stringify({ index: "older" }), { valueEncoding: "utf8" });
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("this build's own publication before a reopen keeps the next checkpoint incremental", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 8);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        await db._rawPut("!x!!journal!state", "a state this build published");
        await db._rawPut('!x!!values!{"head":"event","args":["e1"]}', { index: "changed" });
        await db.close();

        db = await getRootDatabase(capabilities);
        try {
            await db._rawPut('!x!!values!{"head":"event","args":["e2"]}', { index: "changed again" });
            capabilities.logger.logDebug.mockClear();
            await checkpointDatabase(capabilities, "second", db);
            // The state key and the two values; the other six are not looked at.
            expect(lastIncrementalCount(capabilities)).toBe(3);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a database restored from an older copy is rendered in full", async () => {
        const capabilities = getTestCapabilities();
        const live = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), "render-copy-"));
        let db = await seeded(capabilities, 3);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        await db.close();
        fs.cpSync(live, copy, { recursive: true });

        db = await getRootDatabase(capabilities);
        await db._rawPut("!x!!journal!state", "a later state");
        await db._rawPut('!x!!values!{"head":"event","args":["later"]}', { index: "later" });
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
            await checkpointDatabase(capabilities, "third", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("an older build's replica switch keeping the rendered Journal state is rendered in full", async () => {
        const capabilities = getTestCapabilities();
        let db = await seeded(capabilities, 3);
        await db._rawPut("!x!!journal!state", "the state the first checkpoint renders");
        await checkpointDatabase(capabilities, "first", db);
        expect(db.currentReplicaName()).toBe("x");
        await db.close();

        // An older build stages replica y as a copy of x plus one new value, keeping the
        // Journal state text, and moves the replica pointer, all without the hook.
        const level = capabilities.levelDatabase.initialize(
            path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
        );
        await level.open();
        const copies = [];
        for await (const [key, value] of level.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
            if (String(key).startsWith("!x!")) copies.push(["!y!" + String(key).slice(3), value]);
        }
        for (const [key, value] of copies) await level.put(key, value, { keyEncoding: "utf8", valueEncoding: "utf8" });
        await level.put('!y!!values!{"head":"event","args":["older"]}', JSON.stringify({ index: "older" }), { valueEncoding: "utf8" });
        await level.sublevel("_meta", { valueEncoding: "json" }).put("current_replica", "y");
        await level.close();

        db = await getRootDatabase(capabilities);
        try {
            expect(db.currentReplicaName()).toBe("y");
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
        const db = await seeded(capabilities, 3);
        try {
            await db._rawPut("!x!!journal!state", "before");
            await checkpointDatabase(capabilities, "first", db);
            // A publication that lands between the render and the record of its base.
            const git = capabilities.git;
            const wrapped = Object.create(git);
            wrapped.call = async (/** @type {Array<string>} */ ...args) => {
                const result = await git.call(...args);
                if (args.includes("commit")) {
                    await db._rawPut("!x!!journal!state", "written during the checkpoint");
                }
                return result;
            };
            capabilities.git = wrapped;
            await db._rawPut('!x!!values!{"head":"event","args":["e0"]}', { index: "second" });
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
    test("a sublevel clear removes the cleared keys' files at the next checkpoint", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 3);
        try {
            await db._rawPut('!x!!valid!' + '1-abcdefghijklmnop', ["2-abcdefghijklmnop"]);
            await checkpointDatabase(capabilities, "first", db);
            expect([...renderedTree(capabilities).keys()].some((key) => key.startsWith("valid"))).toBe(true);
            // A clear does not pass through the write hook, as `rebuildMergedValidity`'s does not.
            await db.schemaStorageForReplica("x").valid.clear();
            await checkpointDatabase(capabilities, "second", db);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
            expect([...renderedTree(capabilities).keys()].some((key) => key.startsWith("valid"))).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a clear of the inactive replica between two switches is not missed", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 3);
        try {
            const storage = db.schemaStorageForReplica("x");
            await db._rawPut('!x!!valid!' + '1-abcdefghijklmnop', ["2-abcdefghijklmnop"]);
            await checkpointDatabase(capabilities, "first", db);
            await db.setCurrentReplicaPointer("y");
            await storage.valid.clear();
            await db.setCurrentReplicaPointer("x");
            await checkpointDatabase(capabilities, "second", db);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });

    test("a replica switch makes the next checkpoint render in full", async () => {
        const capabilities = getTestCapabilities();
        const db = await seeded(capabilities, 3);
        try {
            await checkpointDatabase(capabilities, "first", db);
            await db._rawPut(`!y!!values!{"head":"event","args":["only-in-y"]}`, { index: 9 });
            await db.setCurrentReplicaPointer("y");
            await checkpointDatabase(capabilities, "second", db);
            expect(renderedTree(capabilities)).toEqual(await fullRenderOf(capabilities, db));
        } finally {
            await db.close();
        }
    });
});
