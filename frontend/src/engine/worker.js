/**
 * The engine worker of the browser build (`docs/specs/skrynia-browser-runtime.md`).
 *
 * It opens the browser host (the virtual file system, the engine's Level databases in
 * IndexedDB), mounts the same routes the Node server mounts, and answers the page's
 * `/api` requests. It also joins this browser to its folder on vau.place and
 * synchronizes while the app is open, and keeps what the browser stores under its
 * storage limit (`docs/specs/skrynia-local-storage-limit.md`): drop passes after each
 * synchronization and on a regular tick, the cache cleanup, and the write-out of
 * access times. It answers Settings' storage section and applies its memory setting.
 */

import "./worker_globals.js";
import { BrowserLevel } from "browser-level";
import host from "../../../backend/src/browser/host.js";
import rootCapabilities from "../../../backend/src/capabilities/root.js";
import server from "../../../backend/src/server.js";
import generators from "../../../backend/src/generators/index.js";
import sync from "../../../backend/src/sync/index.js";
import entry from "../../../backend/src/entry.js";
// The same module the routes' `express` resolves to in this build.
import express from "../../../backend/src/browser/shims/express.js";
import engineOpen from "../../../backend/src/browser/engine_open.js";
import storageFull from "../../../backend/src/storage_full.js";

/** How often the browser synchronizes while open (decision D8). */
const SYNC_INTERVAL_MS = 60 * 1000;
/** How often the storage limit's schedule looks whether a drop pass or a write-out is due. */
const STORAGE_TICK_MS = 60 * 1000;

/** @typedef {import('../../../backend/src/capabilities/root').Capabilities} Capabilities */
/** @typedef {ReturnType<typeof express>} App */

/** @typedef {ReturnType<typeof generators.makeDefaultStorageLimitSchedule>} StorageLimitSchedule */

/**
 * `prepare` writes what the engine keeps outside the database, its `VERSION` file and
 * its log, in the virtual file system all builds share; it runs only once the open
 * decision is to open or migrate (`engine_open.js`).
 * @typedef {{ app: App, capabilities: Capabilities, schedule: StorageLimitSchedule, prepare: () => Promise<void> }} Engine
 */

/** The host, once opened; the database is not touched by opening it. @type {Promise<Engine> | undefined} */
let hosting;
/** The engine, once the open decision opened the database. @type {Engine | undefined} */
let opened;

/**
 * @param {Record<string, string>} environment
 */
async function open(environment) {
    const { capabilities, vfs } = await host.openHost({
        openFsLevel: (name) => new BrowserLevel(name, { valueEncoding: "view" }),
        engineLevelLocation: (name) => name,
        dropLevel: (name) => BrowserLevel.destroy(name),
        environment,
        makeRoot: rootCapabilities.make,
        nowMillis: () => performance.timeOrigin + performance.now(),
    });
    const prepare = async () => {
        // The engine reads its release from a VERSION file next to its sources.
        await host.writeRelease(vfs, "/VERSION", globalThis.VOLODYSLAV_BUILD?.version ?? "");
        // The log is best-effort: a log that cannot be set up opens nothing less.
        await capabilities.logger.setup().catch(() => undefined);
    };
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await server.routeMounts(capabilities)) {
        app.use(path, router);
    }
    app.use(server.routeErrorHandler(capabilities));
    const schedule = generators.makeDefaultStorageLimitSchedule(capabilities, entry.ENTRY_SAVE_READS);
    // The memory setting caps the engine's caches from its start (`memory_caps.js`).
    await schedule.applyMemoryCap().catch((error) => {
        capabilities.logger.logError({ error }, "Could not apply the memory setting");
    });
    return { app, capabilities, schedule, prepare };
}

/**
 * @param {Capabilities} capabilities
 * @param {StorageLimitSchedule} schedule
 */
async function synchronizeQuietly(capabilities, schedule) {
    if (!(await generators.skryniaSync.isSkryniaTransportSelected(capabilities))) return;
    const succeeded = await sync.synchronizeAll(capabilities).then(() => true, (error) => {
        capabilities.logger.logError({ error }, "Synchronization with vau.place failed");
        return false;
    });
    // A synchronization replaces values: `afterSync` deletes the blobs no stub names any
    // more, when this engine wrote since it last did, before it measures for a pass.
    await schedule.afterSync(succeeded).catch((error) => {
        capabilities.logger.logError({ error }, "The storage limit's work after a synchronization failed");
    });
}

/**
 * @param {Capabilities} capabilities
 * @param {StorageLimitSchedule} schedule
 */
async function storageTick(capabilities, schedule) {
    await schedule.tick().catch((error) => {
        capabilities.logger.logError({ error }, "The storage limit's regular work failed");
    });
}

/**
 * What Settings shows of what this browser stores: its storage limit and the smallest
 * one accepted, Volodyslav's own count of what it stores and of what may go to
 * vau.place, the last drop pass and why the total is over the limit, lost items, and
 * what the browser reports for the whole site
 * (`docs/specs/skrynia-local-storage-limit.md`, "Counting bytes", "The floor").
 * @param {StorageLimitSchedule} schedule
 */
async function storageReport(schedule) {
    const report = await schedule.report();
    const estimate = await globalThis.navigator?.storage?.estimate?.().catch(() => undefined);
    return {
        ...report,
        browser: estimate === undefined ? null : { usage: estimate.usage ?? null, quota: estimate.quota ?? null },
    };
}

/**
 * Open the host and decide whether this build may open the database: only at its own
 * version, or by a migration from a version in `migrateFrom`
 * (`backend/src/browser/engine_open.js`). The timers start only once it opened.
 * @param {Record<string, string>} environment
 * @param {unknown} migrateFrom - The versions the starter lets it migrate from.
 */
async function openEngine(environment, migrateFrom) {
    hosting ??= open(environment);
    const engine = await hosting;
    const { capabilities, schedule } = engine;
    const own = globalThis.VOLODYSLAV_BUILD?.version ?? "";
    if (opened === undefined) {
        const answer = await engineOpen.openOrStay(capabilities, {
            own,
            migrateFrom: Array.isArray(migrateFrom) ? migrateFrom.filter((version) => typeof version === "string") : [],
            wait: (millis) => new Promise((resolve) => { setTimeout(resolve, millis); }),
            beforeOpen: engine.prepare,
        });
        if (answer.status === "stayed") return { ...answer, build: own };
        opened = engine;
        setInterval(() => { synchronizeQuietly(capabilities, schedule); }, SYNC_INTERVAL_MS);
        setInterval(() => { storageTick(capabilities, schedule); }, STORAGE_TICK_MS);
    }
    const joined = await generators.skryniaSync.isSkryniaTransportSelected(capabilities);
    if (joined) synchronizeQuietly(capabilities, schedule);
    return { status: "open", joined, build: own };
}

/**
 * @param {MessageEvent} event
 */
async function onMessage(event) {
    const { id, type } = event.data;
    try {
        if (type === "open") {
            self.postMessage({ id, ok: true, ...(await openEngine(event.data.environment, event.data.migrateFrom)) });
            return;
        }
        // Nothing reaches the database before the open decision opened it, so no
        // request, synchronization or timer can start a migration by itself.
        if (opened === undefined) throw new Error("the engine is not open");
        const { app, capabilities, schedule } = opened;
        if (type === "join") {
            await generators.skryniaSync.joinWithInvitationLink(capabilities, event.data.link);
            self.postMessage({ id, ok: true });
            synchronizeQuietly(capabilities, schedule);
            return;
        }
        if (type === "sync") {
            await synchronizeQuietly(capabilities, schedule);
            self.postMessage({ id, ok: true });
            return;
        }
        if (type === "storage") {
            self.postMessage({ id, ok: true, storage: await storageReport(schedule) });
            return;
        }
        if (type === "storage-mend") {
            // Writes the damaged values rows Settings shows again from their records.
            self.postMessage({ id, ok: true, mended: await schedule.mendDamagedRows() });
            return;
        }
        if (type === "memory") {
            // Sets the memory setting when the message carries one, and answers it.
            if (event.data.capBytes !== undefined) await schedule.setMemoryCap(event.data.capBytes);
            self.postMessage({ id, ok: true, memory: await schedule.memory() });
            return;
        }
        if (type === "storage-limit") {
            // Sets the limit when the message carries one, and answers the limit set; a
            // limit below the smallest accepted is refused with the reason.
            const limitBytes = event.data.limitBytes === undefined
                ? await schedule.readLimit()
                : await schedule.setLimit(event.data.limitBytes);
            self.postMessage({ id, ok: true, limitBytes });
            return;
        }
        if (type === "write-out-access-times") {
            await schedule.writeOutAccessTimes();
            self.postMessage({ id, ok: true });
            return;
        }
        if (type === "request") {
            const response = await app.handle(event.data.request);
            self.postMessage({ id, ok: true, response });
            return;
        }
        throw new Error("unknown message " + String(type));
    } catch (error) {
        // A browser's own errors, such as a full storage's `QuotaExceededError`, may
        // carry no message: the page is told their name too, and a full storage also
        // when it is only the cause of the error (`storage_full.js`).
        const name = storageFull.isStorageFullError(error) ? "QuotaExceededError" : error instanceof Error ? error.name : "";
        const message = error instanceof Error ? error.message : String(error);
        self.postMessage({ id, ok: false, error: message === "" ? name : message, errorName: name });
    }
}

self.addEventListener("message", (event) => { onMessage(event); });
