/**
 * A browser migration whose cutover stops after the replica pointer moved and before
 * the replica it left is cleared (`migration_checkpoint.js`). That replica stays at the
 * old version, and while it does its rows keep every value they name from being
 * dropped. The next engine start, which finds the database at the running version,
 * clears it, so a drop pass after the next synchronization drops what a migration with
 * no crash lets it drop (`docs/specs/skrynia-local-storage-limit.md`, "The floor").
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { runMigration, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { nodeDefs } = require("./storage_limit_scenario");
const { dropPass, openBrowser, switchTo, sync, withDb, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(1800000);

/**
 * Count the engine's durable writes, note the one that moves the replica pointer, and
 * make every write from the `crashAt`th on fail.
 * @param {*} engine
 */
function watchWrites(engine) {
    const control = { counting: false, count: 0, crashAt: Infinity, pointerAt: 0 };
    const initialize = engine.capabilities.levelDatabase.initialize;
    engine.capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (/** @type {any[]} */ ...args) => {
                if (control.counting) {
                    control.count += 1;
                    if (method === "batch" && Array.isArray(args[0]) && args[0].some((op) => op.key === "current_replica")) {
                        control.pointerAt = control.count;
                    }
                    if (control.count >= control.crashAt) return Promise.reject(new Error("injected crash"));
                }
                return original(...args);
            };
        }
        return level;
    };
    return control;
}

/** One browser with values large enough to be dropped, published at an older version. */
async function publishedAtOlderVersion() {
    const world = await makeSkryniaWorld();
    const engine = await openBrowser(world, "a", 1000);
    await withGraph(engine, nodeDefs(engine), async (graph) => {
        for (const name of ["a0", "a1", "a2"]) await graph.pull("wrap", [name]);
        await graph.pull("big", ["p"]);
        await graph.pull("big", ["q"]);
    });
    await sync(engine);
    await withDb(engine, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
    await sync(engine);
    const control = watchWrites(engine);
    return { engine, control };
}

/**
 * Migrate to the running version as an engine's start does, keeping every node.
 * @param {*} engine
 */
async function migrate(engine) {
    switchTo(engine);
    await skryniaSync.withMaintenanceFetching(engine.capabilities, async () => {
        const db = await getRootDatabase(engine.capabilities);
        try {
            await valueCache.withMaintenanceValueFetching(engine.capabilities, db, async () => {
                await runMigration(engine.capabilities, db, nodeDefs(engine), async (storage) => {
                    for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
                });
            });
        } finally {
            await db.close();
        }
    });
}

/** The rows of the replica the pointer does not name, and its version. @param {*} engine */
async function leftReplica(engine) {
    return await withDb(engine, async (db) => {
        let rows = 0;
        for await (const key of db.replicaNamespaceSublevel(db.otherReplicaName()).keys()) if (key !== undefined) rows += 1;
        return { rows, version: await db.schemaStorageForReplica(db.otherReplicaName()).global.get("version") };
    });
}

/** Publish at the running version and drop everything droppable. @param {*} engine */
async function syncAndDrop(engine) {
    await sync(engine);
    engine.capabilities.datetime.advanceByDuration(fromDays(2));
    const result = await dropPass(engine, 1);
    return result?.dropped.value.count;
}

describe("a browser migration cutover that stops before it clears the replica it left", () => {
    test("the next start clears that replica, and the values can be dropped again", async () => {
        const clean = await publishedAtOlderVersion();
        Object.assign(clean.control, { counting: true, count: 0 });
        await migrate(clean.engine);
        clean.control.counting = false;
        const { count: writes, pointerAt } = clean.control;
        expect(pointerAt).toBeGreaterThan(0);
        expect(await leftReplica(clean.engine)).toEqual({ rows: 0, version: undefined });
        const expectedDrops = await syncAndDrop(clean.engine);
        expect(expectedDrops).toBeGreaterThan(0);

        const outcomes = [];
        for (let crashAt = pointerAt + 1; crashAt <= writes; crashAt += 1) {
            const { engine, control } = await publishedAtOlderVersion();
            Object.assign(control, { counting: true, count: 0, crashAt });
            const failed = await migrate(engine).then(() => undefined, (error) => error);
            Object.assign(control, { counting: false, crashAt: Infinity });
            const crashed = await leftReplica(engine);
            await migrate(engine);
            outcomes.push({
                crashAt,
                failed: failed !== undefined,
                leftAfterCrash: crashed.rows > 0,
                leftAfterStart: await leftReplica(engine),
                drops: await syncAndDrop(engine),
            });
        }
        // At least one crash point leaves the old replica behind, as the drive found.
        expect(outcomes.some((outcome) => outcome.failed && outcome.leftAfterCrash)).toBe(true);
        expect(outcomes.map(({ crashAt, leftAfterStart, drops }) => ({ crashAt, leftAfterStart, drops })))
            .toEqual(outcomes.map(({ crashAt }) => ({ crashAt, leftAfterStart: { rows: 0, version: undefined }, drops: expectedDrops })));
    });
});
