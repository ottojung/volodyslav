/**
 * Browsers that start their engine again as another release, for the update tests
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * A browser's stored state (its virtual file system and its Level databases) outlives
 * every start of its engine; each start is a worker of one release, whose version is a
 * constant of that build (`version.js`), set here as the build sets it.
 * As in `browser_version_change.test.js`, every program call fails as the browser's
 * `child_process` shim makes it fail. A test file mocks `fs`, `express` and `multer`
 * with the browser shims before it requires this file.
 */

const realFs = jest.requireActual("fs");
const realPath = require("path");
const os = require("os");
const express = require("express");
const { openHost } = require("../src/browser/host");
const { fs: fsShim, unavailable } = require("../src/browser/shims");
const { GrantTransportError } = require("../src/skrynia/errors");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubLogger } = require("./stubs");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { accessTimes, getRootDatabase } = require("../src/generators/incremental_graph/database");
const { storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { defaultGraphMergeOf } = require("../src/generators/interface");
const { ENTRY_SAVE_READS } = require("../src/entry");
const { fromDays, fromMinutes } = require("../src/datetime/duration");
const { joinHost } = require("./skrynia_helpers");

/** What the browser's `child_process` shim does to every program call. */
const NO_PROGRAMS = unavailable.execFile;

/**
 * The error IndexedDB fails a write with when the browser's storage is full: a
 * `DOMException` with no message, which in a browser is an `Error`. Node's
 * `DOMException` is no `Error` of a test's realm, so an `Error` of that name stands in.
 */
function quotaExceeded() {
    const error = new Error("");
    error.name = "QuotaExceededError";
    return error;
}

/**
 * A browser's stored state; with `full` set, its storage refuses every write, as a
 * browser's whose quota is used up does; with `full` at `{ addingMoreThan: bytes }`,
 * as a browser's that is nearly full, it refuses every write whose puts add more than
 * that many bytes, and lets smaller ones and deletes through.
 * @param {string} label
 */
function makeBrowserStorage(label) {
    return { label, levels: realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-atomic-")), fsStore: new Map(), now: undefined, joined: false, full: false };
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

/** @param {unknown} value */
function sizeOf(value) {
    if (value instanceof Uint8Array) return value.byteLength;
    return typeof value === "string" ? value.length : JSON.stringify(value ?? null).length;
}

/**
 * Whether `browser` refuses the write `method` with `args`.
 * @param {*} browser
 * @param {string} method
 * @param {Array<*>} args
 */
function refuses(browser, method, args) {
    const full = browser.full;
    if (full === null || typeof full !== "object") return full === true;
    const puts = method === "put" ? [{ key: args[0], value: args[1] }]
        : method === "batch" && Array.isArray(args[0]) ? args[0].filter((op) => op.type === "put") : [];
    return puts.reduce((bytes, op) => bytes + sizeOf(op.key) + sizeOf(op.value), 0) > full.addingMoreThan;
}

/**
 * Make every write of the engine's Level databases fail while `browser.full` is set.
 * @param {*} capabilities
 * @param {*} browser
 */
function refuseWritesWhenFull(capabilities, browser) {
    const initialize = capabilities.levelDatabase.initialize;
    capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (/** @type {Array<*>} */ ...args) => (refuses(browser, method, args) ? Promise.reject(quotaExceeded()) : original(...args));
        }
        return level;
    };
}

/**
 * Start the engine of `browser` on its stored state, as a worker of the release `version`.
 * It joins `world` at its first start. Nothing is written before the open decision
 * (`engine_open.js`), whose `beforeOpen` is `engine.prepare`.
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
                if (refuses(browser, "batch", [operations])) throw quotaExceeded();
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
    refuseWritesWhenFull(capabilities, browser);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    if (browser.now !== undefined) capabilities.datetime.setDateTime(browser.now);
    accessTimes.accessTimesOf(capabilities);
    // As the worker does (`frontend/src/engine/worker.js`), what the engine keeps outside
    // the database is set up only once the open decision is to open or migrate: pass
    // `engine.prepare` as `beforeOpen`. Its release needs no write.
    const prepare = async () => {
        switchTo(engine);
    };
    const engine = { browser, capabilities, vfs, app: express(), version, prepare };
    switchTo(engine);
    if (browser.joined) {
        capabilities.grantTransport = world.store.transport;
    } else {
        // A browser joins once its first build has opened, with nothing stored yet.
        await prepare();
        await joinHost(capabilities, world, browser.label, { keepMediaLibrary: true });
        browser.joined = true;
    }
    engine.app.use(express.json());
    engine.app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await routeMounts(capabilities)) engine.app.use(path, router);
    engine.app.use(routeErrorHandler(capabilities));
    return engine;
}

/** Close the engine's databases, as closing the tab does. @param {*} engine */
async function stop(engine) {
    switchTo(engine);
    engine.browser.now = engine.capabilities.datetime.now();
    const database = engine.capabilities.interface._database;
    if (database !== null) await database.close();
    await engine.capabilities.temporary.close();
}

/** vau.place out of reach, as the browser knows when it is offline. @param {*} engine */
function goOffline(engine) {
    engine.capabilities.grantTransport = {
        post: () => Promise.reject(new GrantTransportError("offline")), reachable: () => false,
    };
}

/** vau.place reachable as far as the browser knows, but never answering. @param {*} engine */
function hang(engine) {
    engine.capabilities.grantTransport = { post: () => new Promise(() => {}), reachable: () => true };
}

/** @param {number} millis */
function realWait(millis) {
    return new Promise((resolve) => { setTimeout(resolve, millis); });
}

/** What saving an entry answers. @param {*} engine @param {string} rawInput */
async function save(engine, rawInput) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromMinutes(1));
    return await engine.app.handle({
        method: "POST", url: "/api/entries", headers: { "content-type": "multipart/form-data" },
        form: [{ name: "rawInput", value: rawInput }, { name: "clientTimezone", value: "UTC" }],
    });
}

/** @param {*} engine @param {string} rawInput */
async function post(engine, rawInput) {
    const answer = await save(engine, rawInput);
    if (answer.status !== 201) throw new Error("saving an entry answered " + String(answer.status) + ": " + new TextDecoder().decode(answer.body));
}

/** Every entry's text the entry list shows, sorted. @param {*} engine */
async function entries(engine) {
    switchTo(engine);
    const answer = await engine.app.handle({ method: "GET", url: "/api/entries?limit=1000", headers: {} });
    if (answer.status !== 200) throw new Error("the entry list answered " + String(answer.status) + ": " + new TextDecoder().decode(answer.body));
    return JSON.parse(new TextDecoder().decode(answer.body)).results.map((/** @type {*} */ entry) => entry.original).sort();
}

/** @param {*} engine */
async function sync(engine) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await engine.capabilities.interface.synchronizeDatabase();
}

/** Drop everything droppable, with the default graph's kept values. @param {*} engine */
async function dropAll(engine) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromDays(2));
    const keptLocal = valueCache.keptLocalOf(defaultGraphMergeOf(engine.capabilities), ENTRY_SAVE_READS);
    return await storageLimit.runDropPass(engine.capabilities, { limitBytes: 1, keptLocal });
}

/**
 * Every row of both replicas, the replica pointer and the stored version, for checks
 * that nothing was written.
 * @param {*} engine
 */
async function dump(engine) {
    switchTo(engine);
    const db = await getRootDatabase(engine.capabilities);
    try {
        /** @type {Record<string, string>} */
        const rows = {};
        for (const name of ["x", "y"]) {
            for await (const [key, value] of db.replicaNamespaceSublevel(name).iterator()) rows[name + ":" + String(key)] = JSON.stringify(value);
        }
        return { active: db.currentReplicaName(), version: await db.getGlobalVersion(), rows };
    } finally {
        await db.close();
    }
}

/** The rows of the replica the pointer does not name. @param {*} engine */
async function inactiveRows(engine) {
    switchTo(engine);
    const db = await getRootDatabase(engine.capabilities);
    try {
        let rows = 0;
        for await (const key of db.replicaNamespaceSublevel(db.otherReplicaName()).keys()) if (key !== undefined) rows += 1;
        return rows;
    } finally {
        await db.close();
    }
}

/**
 * Count the engine's durable writes, note the one that moves the replica pointer and
 * how many do, and make every write from the `crashAt`th on fail.
 * @param {*} engine
 */
function watchWrites(engine) {
    const control = { counting: true, count: 0, crashAt: Infinity, pointerAt: 0, pointerWrites: 0 };
    const initialize = engine.capabilities.levelDatabase.initialize;
    engine.capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
        const level = initialize(databasePath);
        for (const method of ["batch", "put", "del", "clear"]) {
            const original = level[method].bind(level);
            level[method] = (/** @type {Array<*>} */ ...args) => {
                if (control.counting) {
                    control.count += 1;
                    if (method === "batch" && Array.isArray(args[0]) && args[0].some((op) => op.key === "current_replica")) {
                        control.pointerAt = control.count;
                        control.pointerWrites += 1;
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

module.exports = {
    dropAll,
    dump,
    entries,
    goOffline,
    hang,
    inactiveRows,
    makeBrowserStorage,
    post,
    realWait,
    save,
    start,
    stop,
    switchTo,
    sync,
    watchWrites,
};
