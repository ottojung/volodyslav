/**
 * Browser engines on one in-memory grant service, for the storage-limit tests
 * (`docs/specs/skrynia-local-storage-limit.md`).
 *
 * Every engine module must be loaded with `fs`, `express` and `multer` resolved to the
 * browser shims, as the browser build does: a test file mocks them with `jest.doMock`
 * before it requires this file. Every engine shares the one browser file system shim,
 * so a test switches it to the engine it works on with `switchTo(engine)` (the helpers here
 * do so themselves).
 */

// The real file system, for the engines' Level databases: `fs` itself is the browser shim here.
const realFs = jest.requireActual("fs");
const realPath = require("path");
const os = require("os");
const express = require("express");
const { openHost } = require("../src/browser/host");
const { fs: fsShim } = require("../src/browser/shims");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubLogger, stubRandomSeed } = require("./stubs");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { accessTimes, getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, skryniaSync, storageLimit, valueCache } = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { joinHost, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

/** Nothing stays on the device whatever the limit: the test graphs have no merge nodes. */
const KEPT_LOCAL = valueCache.keptLocalOf(NO_MERGE_RULES, []);

/**
 * Open a browser engine and join it to `world` as `label`.
 * @param {*} world
 * @param {string} label
 * @param {number} seed
 */
async function openBrowser(world, label, seed) {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-limit-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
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
        hostname: () => label,
        analyzerHostname: () => label,
    };
    stubLogger(capabilities);
    stubDatetime(capabilities);
    stubRandomSeed(capabilities, seed);
    // The engine's access times are dated by its clock, as the worker's schedule arranges.
    accessTimes.accessTimesOf(capabilities);
    const engine = { label, capabilities, vfs, app: express(), edits: {} };
    switchTo(engine);
    await joinHost(capabilities, world, label, { keepMediaLibrary: true });
    engine.app.switchTo(express.json());
    for (const { path, router } of await routeMounts(capabilities)) engine.app.switchTo(path, router);
    engine.app.switchTo(routeErrorHandler(capabilities));
    return engine;
}

/** Make the browser file system shim the one of `engine`. @param {*} engine */
function switchTo(engine) {
    fsShim.holder.current = engine.vfs;
    return engine;
}

/**
 * Run `fn` on the engine's live database and close it again.
 * @template T
 * @param {*} engine
 * @param {(db: *) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withDb(engine, fn) {
    switchTo(engine);
    const db = await getRootDatabase(engine.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/**
 * Run `fn` on a graph of `nodeDefs` that fetches dropped values back.
 * @param {*} engine
 * @param {Array<*>} nodeDefs
 * @param {(graph: *) => Promise<void>} fn
 */
async function withGraph(engine, nodeDefs, fn) {
    await withDb(engine, async (db) => {
        await fn(await createIncrementalGraph(engine.capabilities, db, nodeDefs, valueCache.makeMissingDataSource(engine.capabilities, db)));
    });
}

/** Synchronize one engine with vau.place. @param {*} engine */
async function sync(engine) {
    switchTo(engine);
    engine.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(engine.capabilities, skryniaSyncOptions());
}

/**
 * Write a capture into the engine's assets directory.
 * @param {*} engine
 * @param {string} relative - Such as `2027-01/05/e1/photo.jpg`.
 * @param {Uint8Array} bytes
 */
async function capture(engine, relative, bytes) {
    switchTo(engine);
    await engine.vfs.promises.mkdir(realPath.posix.dirname("/vy/assets/" + relative), { recursive: true });
    await engine.vfs.promises.writeFile("/vy/assets/" + relative, bytes);
}

/**
 * Ask the engine's assets route for a file, as an `<img>` does.
 * @param {*} engine
 * @param {string} relative
 */
async function requestAsset(engine, relative) {
    switchTo(engine);
    return await engine.app.handle({ method: "GET", url: "/api/assets/" + relative, headers: {} });
}

/**
 * One drop pass with `limitBytes`.
 * @param {*} engine
 * @param {number} limitBytes
 */
async function dropPass(engine, limitBytes) {
    switchTo(engine);
    return await storageLimit.runDropPass(engine.capabilities, { limitBytes, keptLocal: KEPT_LOCAL });
}

/** @param {number} size @param {number} seed */
function bytesOf(size, seed) {
    return new Uint8Array(size).map((_, i) => (i * 31 + seed) % 251);
}

module.exports = {
    KEPT_LOCAL,
    bytesOf,
    capture,
    dropPass,
    openBrowser,
    requestAsset,
    sync,
    switchTo,
    withDb,
    withGraph,
};
