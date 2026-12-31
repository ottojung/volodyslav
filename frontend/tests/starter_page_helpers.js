/**
 * The starter page (`src/starter/starter.js`) over fake builds, for the starter page
 * tests: a fake Cache Storage, a fake vau.place, and fake builds whose engines answer
 * as each test says.
 */

import { createHash } from "node:crypto";
import { ReadableStream } from "node:stream/web";
import { announce } from "../src/starter/contract.js";
import { buildFileUrl, writeRegistry } from "../src/starter/registry.js";

export const ROOT = new URL("http://localhost/a/volodyslav/");

/** Releases of one tag, oldest first, so each one's name proves it newer than the one before. */
export const [Z, A, B, C, D] = [0, 1, 2, 3, 4].map((count) => `v0.1.0-${count}-g000000${count}`);
const realSetTimeout = globalThis.setTimeout;

/** A minimal `Response`: jsdom has none. */
class FakeResponse {
    /** @param {string | null | ArrayBuffer} body @param {{ status?: number }} [init] */
    constructor(body, init = {}) { this.given = body; this.status = init.status ?? 200; this.ok = this.status < 300; this.headers = { get: () => null }; }
    /** The body as `fetch` gives it: a stream of its bytes, in one part. */
    get body() {
        const bytes = new Uint8Array(this.bytes());
        return new ReadableStream({ start: (controller) => { controller.enqueue(bytes); controller.close(); } });
    }
    /** @returns {ArrayBuffer} */
    bytes() { return typeof this.given === "string" || this.given === null ? new TextEncoder().encode(String(this.given)).buffer : this.given; }
    async text() { return Buffer.from(this.bytes()).toString("utf8"); }
    async json() { return JSON.parse(await this.text()); }
    async arrayBuffer() { return this.bytes(); }
}

/** The platform's SHA-256, which jsdom lacks. */
const subtle = { digest: async (/** @type {string} */ _name, /** @type {ArrayBuffer} */ bytes) => new Uint8Array(createHash("sha256").update(new Uint8Array(bytes)).digest()).buffer };
/** The SHA-256 of a fake build's every file, whose text is "code". */
const CODE_HASH = createHash("sha256").update("code").digest("hex");

/** What Firefox throws at a site over its share for a read of its Cache Storage: no `Error`. */
const NO_DEVICE_SPACE = {
    name: "NS_ERROR_FILE_NO_DEVICE_SPACE",
    result: 0x80520010,
    toString: () => '[Exception... "File error: No device space" nsresult: "0x80520010 (NS_ERROR_FILE_NO_DEVICE_SPACE)" location: "<unknown>" data: no]',
};

/**
 * @param {{ full: boolean, refuseReads?: boolean }} quota - While `full`, every write fails as
 *   a full storage fails it; while `refuseReads`, every read too.
 */
function fakeCaches(quota) {
    /** @type {Map<string, Map<string, FakeResponse>>} */
    const stores = new Map();
    const cacheOf = (/** @type {string} */ name) => {
        const store = stores.get(name) ?? new Map();
        stores.set(name, store);
        return {
            match: async (/** @type {string} */ url) => { if (quota.refuseReads === true) throw NO_DEVICE_SPACE; return store.get(url); },
            put: async (/** @type {string} */ url, /** @type {*} */ r) => {
                if (quota.full) throw Object.assign(new Error("Quota exceeded."), { name: "QuotaExceededError" });
                store.set(url, r);
            },
            delete: async (/** @type {string} */ url) => store.delete(url),
        };
    };
    return {
        stores,
        quota,
        open: async (/** @type {string} */ name) => cacheOf(name),
        match: async (/** @type {string} */ url, /** @type {*} */ { cacheName }) => { if (quota.refuseReads === true) throw NO_DEVICE_SPACE; return stores.get(cacheName)?.get(url); },
        keys: async () => { if (quota.refuseReads === true) throw NO_DEVICE_SPACE; return [...stores.keys()]; },
        delete: async (/** @type {string} */ name) => stores.delete(name),
    };
}

/** @param {string} version */
export function manifestOf(version) {
    const files = [`boot-${version}.js`, `main-${version}.js`];
    return { contract: 1, version, files, hashes: Object.fromEntries(files.map((file) => [file, CODE_HASH])), boot: `boot-${version}.js`, main: `main-${version}.js`, css: [] };
}

/**
 * Start the starter page over builds whose engines answer as `answers` says, with the
 * newest release `newest` and the builds `served` on the fake vau.place, the builds
 * `cached` already downloaded here, and the caches `named` with no file in them. The fake service worker answers a build's files
 * from its cache first, as `sw.js` does.
 * A module script runs once per document, so an entry loaded again announces nothing,
 * as in a browser.
 * The files of `slow.version` arrive only once `slow.until` resolves; `quota` is the
 * storage's, which an engine may fill.
 * The builds of `wrongBytes` are cached with other bytes than their `build.json` gives;
 * no file of the builds `unfetchable` can be fetched; the builds of `brokenManifest`
 * are cached with a damaged `build.json`, which can't be fetched again.
 * An engine answers as the build `engineOf` names for its version, or its own.
 * @param {{ wrongBytes?: Array<string>, unfetchable?: Array<string>, brokenManifest?: Array<string>, engineOf?: Record<string, string>, registry?: *, answers: Record<string, (migrateFrom: Array<string>, signal: AbortSignal) => *>, newest: string | undefined, served: Array<string>, cached?: Array<string>, named?: Array<string>, mountFails?: Array<string>, bootFails?: Array<string>, full?: boolean, refuseReads?: boolean, lock?: boolean, locks?: boolean, delays?: (ms: number) => number, slow?: { version: string, until: Promise<unknown> }, quota?: { full: boolean, refuseReads?: boolean } }} setup
 */
export async function startPage(setup) {
    const quota = setup.quota ?? { full: false };
    const caches = fakeCaches(quota);
    globalThis.caches = caches;
    globalThis.Response = FakeResponse;
    Object.defineProperty(globalThis.crypto, "subtle", { value: subtle, configurable: true });
    if (setup.registry !== undefined) await writeRegistry(caches, ROOT, setup.registry);
    for (const version of setup.cached ?? []) {
        const store = await caches.open("vy-build-" + version);
        for (const file of manifestOf(version).files) await store.put(buildFileUrl(ROOT, version, file), new FakeResponse((setup.wrongBytes ?? []).includes(version) ? "other bytes" : "code"));
        const broken = (setup.brokenManifest ?? []).includes(version);
        await store.put(buildFileUrl(ROOT, version, "build.json"), new FakeResponse(broken ? "{ damaged" : JSON.stringify(manifestOf(version))));
    }
    for (const version of setup.named ?? []) await caches.open("vy-build-" + version);
    quota.full = setup.full === true;
    quota.refuseReads = setup.refuseReads === true;
    const cachedVersion = (/** @type {string} */ url) => (setup.cached ?? []).find((v) => url.startsWith(buildFileUrl(ROOT, v, "")) && caches.stores.has("vy-build-" + v));
    globalThis.fetch = jest.fn(async (/** @type {string} */ asked) => {
        // The mark that sends a request past a build's cache (`pastCache`) is no part of the address served.
        const unmarked = new URL(asked);
        unmarked.searchParams.delete("vy-past-cache");
        const url = unmarked.href;
        if (url === new URL("build.json", ROOT).href) {
            if (setup.newest === undefined) throw new Error("offline");
            return new FakeResponse(JSON.stringify(manifestOf(setup.newest)));
        }
        const version = setup.served.find((v) => url.startsWith(buildFileUrl(ROOT, v, ""))) ?? cachedVersion(url);
        // A damaged build.json comes from its cache as it is, and past it from no vau.place.
        if (version !== undefined && (setup.brokenManifest ?? []).includes(version) && url.endsWith("build.json")) {
            if (asked !== url) throw new Error("offline");
            return new FakeResponse("{ damaged");
        }
        if (version === undefined || (setup.unfetchable ?? []).includes(version)) return new FakeResponse("not found", { status: 404 });
        if (setup.slow !== undefined && version === setup.slow.version && !url.endsWith("build.json")) await setup.slow.until;
        return new FakeResponse(url.endsWith("build.json") ? JSON.stringify(manifestOf(version)) : "code");
    });
    if (setup.delays !== undefined) {
        const delays = setup.delays;
        jest.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...rest) => realSetTimeout(callback, delays(ms ?? 0), ...rest));
    }
    const engines = [];
    const mounted = [];
    const request = jest.fn((_name, options, callback) => {
        const free = setup.lock !== false;
        const run = typeof options === "function" ? options : callback;
        if (typeof options === "function") return Promise.resolve(undefined);
        run(free ? {} : null);
        return Promise.resolve(undefined);
    });
    Object.defineProperty(globalThis.navigator, "locks", { value: setup.locks === false ? undefined : { request }, configurable: true });
    document.head.innerHTML = '<meta name="volodyslav-root" content="/a/volodyslav/">';
    document.body.innerHTML = '<div id="root"></div>';
    /** @type {Set<string>} */
    const ran = new Set();
    jest.spyOn(document.head, "appendChild").mockImplementation((node) => {
        const src = node.src ?? "";
        const version = setup.served.find((v) => src.startsWith(buildFileUrl(ROOT, v, ""))) ?? cachedVersion(src);
        const once = !ran.has(src);
        ran.add(src);
        queueMicrotask(() => {
            const bootFails = src.includes("/boot-") && (setup.bootFails ?? []).includes(version ?? "");
            if (version === undefined || bootFails) { node.dispatchEvent(new Event("error")); return; }
            if (!once) { node.dispatchEvent(new Event("load")); return; }
            if (src.includes("/boot-")) {
                announce("boot", version, {
                    openEngine: async (/** @type {Array<string>} */ migrateFrom, /** @type {AbortSignal} */ signal) => {
                        const engine = { version, migrateFrom, answer: await setup.answers[version](migrateFrom, signal), build: setup.engineOf?.[version] ?? version, terminate: jest.fn() };
                        engines.push(engine);
                        return engine;
                    },
                });
            } else {
                const fails = (setup.mountFails ?? []).includes(version);
                announce("main", version, {
                    mount: async (/** @type {*} */ _root, /** @type {*} */ engine) => {
                        if (fails) throw new Error("the screens fail to load");
                        mounted.push(engine.version);
                    },
                });
            }
            node.dispatchEvent(new Event("load"));
        });
        return node;
    });
    jest.isolateModules(() => { require("../src/starter/starter.js"); });
    await settle();
    return { caches, engines, mounted, request, text: () => document.getElementById("root")?.textContent ?? "" };
}

export async function settle() {
    for (let i = 0; i < 200; i += 1) await new Promise((resolve) => { realSetTimeout(resolve, 5); });
}

/** @param {*} caches */
export function buildCaches(caches) {
    return [...caches.stores.keys()].filter((name) => name.startsWith("vy-build-")).sort();
}


export const OPEN = () => ({ status: "open", joined: true });
export const OFFLINE = () => ({ status: "stayed", storedVersion: A, reason: "needs-vau-place", detail: "offline" });
export const STAYS_AT = (/** @type {string} */ stored) => () => ({ status: "stayed", storedVersion: stored, reason: "other-version", detail: "" });
/** An update that runs until the starter ends its worker. */
export const RUNS_LONG = (/** @type {Array<string>} */ _from, /** @type {AbortSignal} */ signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ status: "crashed", detail: "ended" }));
});
