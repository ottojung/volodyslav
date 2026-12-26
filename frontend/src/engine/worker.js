/**
 * The engine worker of the browser build (`docs/specs/skrynia-browser-runtime.md`).
 *
 * It opens the browser host (the virtual file system, the engine's Level databases in
 * IndexedDB), mounts the same routes the Node server mounts, and answers the page's
 * `/api` requests. It also joins this browser to its folder on vau.place and
 * synchronizes while the app is open.
 */

import "./worker_globals.js";
import { BrowserLevel } from "browser-level";
import host from "../../../backend/src/browser/host.js";
import rootCapabilities from "../../../backend/src/capabilities/root.js";
import server from "../../../backend/src/server.js";
import generators from "../../../backend/src/generators/index.js";
import sync from "../../../backend/src/sync/index.js";
// The same module the routes' `express` resolves to in this build.
import express from "../../../backend/src/browser/shims/express.js";

/** How often the browser synchronizes while open (decision D8). */
const SYNC_INTERVAL_MS = 60 * 1000;

/** @typedef {import('../../../backend/src/capabilities/root').Capabilities} Capabilities */
/** @typedef {ReturnType<typeof express>} App */

/** @type {Promise<{ app: App, capabilities: Capabilities }> | undefined} */
let opening;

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
    // The engine reads its release from a VERSION file next to its sources.
    await vfs.promises.writeFile("/VERSION", globalThis.VOLODYSLAV_BUILD?.version ?? "");
    await capabilities.logger.setup().catch(() => undefined);
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await server.routeMounts(capabilities)) {
        app.use(path, router);
    }
    app.use(server.routeErrorHandler(capabilities));
    return { app, capabilities };
}

/** @param {Capabilities} capabilities */
async function synchronizeQuietly(capabilities) {
    if (!(await generators.skryniaSync.isSkryniaTransportSelected(capabilities))) return;
    await sync.synchronizeAll(capabilities).catch((error) => {
        capabilities.logger.logError({ error }, "Synchronization with vau.place failed");
    });
    // A synchronization replaces values, so blobs no stub names any more are deleted after it.
    await generators.browserStorage.collectUnusedBlobs(capabilities).catch((error) => {
        capabilities.logger.logError({ error }, "Could not delete unused blobs");
    });
}

/**
 * What this browser stores: Volodyslav's own count of its database, and what the
 * browser reports for the whole site (`docs/specs/skrynia-local-storage-limit.md`,
 * "Counting bytes").
 * @param {Capabilities} capabilities
 */
async function storageReport(capabilities) {
    const counted = await generators.browserStorage.storedBytesUsage(capabilities);
    const estimate = await globalThis.navigator?.storage?.estimate?.().catch(() => undefined);
    return {
        counted: counted ?? null,
        browser: estimate === undefined ? null : { usage: estimate.usage ?? null, quota: estimate.quota ?? null },
    };
}

/**
 * @param {MessageEvent} event
 */
async function onMessage(event) {
    const { id, type } = event.data;
    try {
        if (type === "open") {
            const first = opening === undefined;
            opening ??= open(event.data.environment);
            const { capabilities } = await opening;
            if (first) setInterval(() => { synchronizeQuietly(capabilities); }, SYNC_INTERVAL_MS);
            const joined = await generators.skryniaSync.isSkryniaTransportSelected(capabilities);
            self.postMessage({ id, ok: true, joined });
            if (joined) synchronizeQuietly(capabilities);
            return;
        }
        if (opening === undefined) throw new Error("the engine is not open");
        const { app, capabilities } = await opening;
        if (type === "join") {
            await generators.skryniaSync.joinWithInvitationLink(capabilities, event.data.link);
            self.postMessage({ id, ok: true });
            synchronizeQuietly(capabilities);
            return;
        }
        if (type === "sync") {
            await synchronizeQuietly(capabilities);
            self.postMessage({ id, ok: true });
            return;
        }
        if (type === "storage") {
            self.postMessage({ id, ok: true, storage: await storageReport(capabilities) });
            return;
        }
        if (type === "request") {
            const response = await app.handle(event.data.request);
            self.postMessage({ id, ok: true, response });
            return;
        }
        throw new Error("unknown message " + String(type));
    } catch (error) {
        self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
}

self.addEventListener("message", (event) => { onMessage(event); });
