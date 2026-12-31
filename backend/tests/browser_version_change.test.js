/**
 * A new release of the browser app starting on a database of the old one
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * A browser build carries its release as a constant the engine reads (`version.js`), so
 * a new build is a new version, and its first start runs the version migration. A browser
 * has no Git: here every program call fails as the browser's `child_process` shim makes
 * it fail, so the migration runs exactly as in a browser. Two browsers save entries and
 * synchronize; each one then restarts with a new release, and every entry, value and
 * Journal record must survive the migration, and the two must synchronize afterwards.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const express = require("express");
const { openHost } = require("../src/browser/host");
const { openOrStay } = require("../src/browser/engine_open");
const { fs: fsShim, unavailable } = require("../src/browser/shims");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubLogger } = require("./stubs");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { getRootDatabase, isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const { RECORD_KEYS } = require("../src/generators/incremental_graph/journal_store");
const { fromMinutes } = require("../src/datetime/duration");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(600000);

/** What the browser's `child_process` shim does to every program call. */
const NO_PROGRAMS = unavailable.execFile;

/**
 * One browser's stored state: its virtual file system and its Level databases. It
 * outlives every start of its engine.
 * @param {string} label
 */
function makeBrowserStorage(label) {
    return { label, levels: realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-update-")), fsStore: new Map(), now: undefined };
}

/**
 * Start the engine of `browser` on its stored state, as a worker of the release `version`.
 * @param {*} world
 * @param {*} browser
 * @param {string} version
 */
async function start(world, browser, version) {
    const { fsStore, levels } = browser;
    const { capabilities, vfs } = await openHost({
        openFsLevel: () => ({
            open: async () => {},
            get: async (key) => fsStore.get(key),
            batch: async (operations) => {
                for (const op of operations) {
                    if (op.type === "put") fsStore.set(op.key, op.value);
                    else fsStore.delete(op.key);
                }
            },
            iterator: async function* iterator({ gte, lt }) {
                for (const [key, value] of [...fsStore].sort()) if (key >= gte && key < lt) yield [key, value];
            },
        }),
        engineLevelLocation: (name) => realPath.join(levels, name),
        dropLevel: async (name) => { realFs.rmSync(realPath.join(levels, name), { recursive: true, force: true }); },
        environment: {},
        makeRoot: getMockedRootCapabilities,
        nowMillis: () => 0,
    });
    capabilities.environment = {
        ...capabilities.environment,
        workingDirectory: () => "/vy/wd",
        eventLogAssetsDirectory: () => "/vy/assets",
        hostname: () => browser.label,
        analyzerHostname: () => browser.label,
    };
    capabilities.git = { call: NO_PROGRAMS, callWithInput: NO_PROGRAMS, ensureAvailable: NO_PROGRAMS };
    stubLogger(capabilities);
    stubDatetime(capabilities);
    if (browser.now !== undefined) capabilities.datetime.setDateTime(browser.now);
    const engine = { browser, capabilities, vfs, app: express(), version };
    switchTo(engine);
    if (browser.joined === true) {
        capabilities.grantTransport = world.store.transport;
    } else {
        await joinHost(capabilities, world, browser.label, { keepMediaLibrary: true });
        browser.joined = true;
    }
    engine.app.use(express.json());
    engine.app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await routeMounts(capabilities)) engine.app.use(path, router);
    engine.app.use(routeErrorHandler(capabilities));
    return engine;
}

/**
 * Make `engine` the running one: its virtual file system is `fs`, and its release is the
 * build's constant `version.js` reads.
 * @param {*} engine
 */
function switchTo(engine) {
    fsShim.holder.current = engine.vfs;
    globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: engine.version };
    return engine;
}

/** Close the engine's databases, as closing the tab does. @param {*} engine */
async function stop(engine) {
    switchTo(engine);
    engine.browser.now = engine.capabilities.datetime.now();
    // The interface keeps its database open while the engine runs.
    const database = engine.capabilities.interface._database;
    if (database !== null) await database.close();
    await engine.capabilities.temporary.close();
}

/**
 * Check a route's answer, showing what the engine logged when it is not `status`.
 * @param {*} engine
 * @param {*} answer
 * @param {number} status
 */
function expectStatus(engine, answer, status) {
    const stackOf = (/** @type {*} */ value) => (typeof value === "string" && value.includes("\n    at ") ? value : value?.stack);
    const stacks = (/** @type {*} */ fields) => Object.values(fields ?? {}).map(stackOf).filter(Boolean);
    const logged = () => engine.capabilities.logger.logError.mock.calls.map((call) => [call[1], ...stacks(call[0])].join("\n"));
    expect(answer.status === status ? status : { status: answer.status, logged: logged() }).toBe(status);
}

/** @param {*} engine @param {string} rawInput */
async function post(engine, rawInput) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromMinutes(1));
    const answer = await engine.app.handle({
        method: "POST", url: "/api/entries", headers: { "content-type": "multipart/form-data" },
        form: [{ name: "rawInput", value: rawInput }, { name: "clientTimezone", value: "UTC" }],
    });
    expectStatus(engine, answer, 201);
}

/** @param {*} engine */
async function sync(engine) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await engine.capabilities.interface.synchronizeDatabase();
}

/**
 * Synchronize while the other browser has not published at the new release yet: its
 * folder is refused for its version, and only that.
 * @param {*} engine
 */
async function syncWithPeerAtOldRelease(engine) {
    const failed = await sync(engine).then(() => undefined, (error) => error);
    expect(isSyncMergeAggregateError(failed)).toBe(true);
    expect(String(failed.message)).toMatch(/declares a different database version than the receiver/);
    // The page says it in plain words; the technical text stays in the details.
    expect(failed.failures.map((/** @type {*} */ failure) => failure.plain)).toEqual([
        expect.stringMatching(/^This device and .+ run different versions of Volodyslav, so they don't sync: entries saved on one don't reach the other until both run the same version\. Settings says whether an update waits here\.$/),
    ]);
}

/** Every entry the entry list shows. @param {*} engine */
async function entries(engine) {
    switchTo(engine);
    const answer = await engine.app.handle({ method: "GET", url: "/api/entries?limit=100", headers: {} });
    expectStatus(engine, answer, 200);
    const results = JSON.parse(new TextDecoder().decode(answer.body)).results;
    return results.map((/** @type {*} */ entry) => ({ id: entry.id, original: entry.original, date: entry.date }))
        .sort((/** @type {*} */ x, /** @type {*} */ y) => (x.id < y.id ? -1 : 1));
}

/**
 * The stopped engine's active replica: its version, every value by node key, and every
 * Journal record by key.
 * @param {*} engine
 */
async function replica(engine) {
    switchTo(engine);
    const db = await getRootDatabase(engine.capabilities);
    try {
        const name = db.currentReplicaName();
        const storage = db.schemaStorageForReplica(name);
        const lookup = await db.loadIdentifierLookupForReplica(name);
        /** @type {Record<string, string>} */
        const values = {};
        for await (const [identifier, value] of storage.values.entries()) {
            values[String(lookup.idToKey.get(String(identifier)))] = JSON.stringify(value);
        }
        /** @type {Record<string, string>} */
        const records = {};
        for await (const [key, text] of storage.journal.entries(RECORD_KEYS)) records[String(key)] = String(text);
        return { version: await storage.global.get("version"), values, records };
    } finally {
        await db.close();
    }
}

/** Node heads the release's migration deletes. */
const DELETED_HEADS = ["sorted_events_descending", "sorted_events_ascending", "last_entries", "first_entries"];

/**
 * Restart `engine` as the release `version` and check that its migration kept everything.
 * @param {*} world
 * @param {*} engine
 * @param {string} version
 */
async function update(world, engine, version) {
    const listed = await entries(engine);
    // Opening each entry computes its own nodes, so the database holds more than the list.
    for (const { id } of listed) {
        expectStatus(engine, await engine.app.handle({ method: "GET", url: `/api/entries/${id}`, headers: {} }), 200);
    }
    await stop(engine);
    const before = await replica(engine);
    const updated = await start(world, engine.browser, version);
    // The open decision runs the migration, as the starter asks it to; a request of the
    // new build alone never migrates (`version_gate.js`).
    expect((await updated.app.handle({ method: "GET", url: "/api/entries?limit=100", headers: {} })).status).toBe(500);
    expect(await openOrStay(updated.capabilities, { own: version, migrateFrom: [before.version], wait: async () => undefined, beforeOpen: async () => undefined })).toEqual({ status: "open" });
    expect(await entries(updated)).toEqual(listed);
    await stop(updated);
    const after = await replica(updated);
    expect({ before: before.version, after: after.version }).toEqual({ before: expect.any(String), after: version });
    expect(before.version).not.toBe(version);
    for (const [key, text] of Object.entries(before.records)) expect([key, after.records[key]]).toEqual([key, text]);
    for (const [key, value] of Object.entries(after.values)) expect([key, value]).toEqual([key, before.values[key]]);
    const gone = Object.keys(before.values).filter((key) => after.values[key] === undefined);
    expect(gone.filter((key) => !DELETED_HEADS.some((head) => key.includes(`"${head}"`)))).toEqual([]);
    expect(Object.keys(after.values).length).toBeGreaterThan(listed.length);
    return await start(world, engine.browser, version);
}

describe("a new release of the browser app", () => {
    test("migrates a browser database with data, keeps everything, and synchronizes after", async () => {
        const world = await makeSkryniaWorld();
        let a = await start(world, makeBrowserStorage("a"), "v-old");
        let b = await start(world, makeBrowserStorage("b"), "v-old");
        await post(a, "food [certainty 9] pizza");
        await post(a, "sleep 8 hours");
        await sync(a);
        await post(b, "walk in the park");
        await sync(b);
        await sync(a);
        await post(a, "food soup");
        await sync(a);
        await sync(b);
        const shared = await entries(a);
        expect(shared).toHaveLength(4);
        expect(await entries(b)).toEqual(shared);

        a = await update(world, a, "v-new");
        b = await update(world, b, "v-new");

        await post(a, "after the update");
        // The first synchronization after the updates finds the other browser's folder
        // still at the old release, and fails for it alone (`skrynia-failure-and-offline.md`).
        await syncWithPeerAtOldRelease(a);
        await sync(b);
        await sync(a);
        const later = await entries(a);
        expect(later).toHaveLength(5);
        expect(later.map((entry) => entry.original)).toEqual(expect.arrayContaining(["after the update", ...shared.map((entry) => entry.original)]));
        expect(await entries(b)).toEqual(later);
        await stop(a);
        await stop(b);
    });
});
