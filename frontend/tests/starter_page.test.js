/**
 * The starter page (`src/starter/starter.js`) over fake builds: it runs an engine only
 * while it holds the Web Lock, tries a waiting update first, opens the build of the
 * version the data is at, mounts only that one, keeps every build the data may need,
 * still looks for a fixed release when nothing could start, and still opens the data's
 * build when the storage is full (`docs/specs/skrynia-browser-runtime.md`, "Installing
 * and updating the app").
 */

import { announce } from "../src/starter/contract.js";
import { buildFileUrl, readRegistry, writeRegistry } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";

const ROOT = new URL("http://localhost/a/volodyslav/");
const realSetTimeout = globalThis.setTimeout;

/** A minimal `Response`: jsdom has none. */
class FakeResponse {
    /** @param {string | null} body @param {{ status?: number }} [init] */
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.ok = this.status < 300; this.headers = {}; }
    async json() { return JSON.parse(String(this.body)); }
}

function fakeCaches() {
    /** @type {Map<string, Map<string, FakeResponse>>} */
    const stores = new Map();
    const quota = { full: false };
    const cacheOf = (/** @type {string} */ name) => {
        const store = stores.get(name) ?? new Map();
        stores.set(name, store);
        return {
            match: async (/** @type {string} */ url) => store.get(url),
            put: async (/** @type {string} */ url, /** @type {*} */ r) => {
                if (quota.full) throw Object.assign(new Error("Quota exceeded."), { name: "QuotaExceededError" });
                store.set(url, r);
            },
        };
    };
    return {
        stores,
        quota,
        open: async (/** @type {string} */ name) => cacheOf(name),
        match: async (/** @type {string} */ url, /** @type {*} */ { cacheName }) => stores.get(cacheName)?.get(url),
        keys: async () => [...stores.keys()],
        delete: async (/** @type {string} */ name) => stores.delete(name),
    };
}

/** @param {string} version */
function manifestOf(version) {
    return { contract: 1, version, files: [`boot-${version}.js`, `main-${version}.js`], boot: `boot-${version}.js`, main: `main-${version}.js`, css: [] };
}

/**
 * Start the starter page over builds whose engines answer as `answers` says, with the
 * newest release `newest` and the builds `served` on the fake vau.place, and the builds
 * `cached` already downloaded here. The fake service worker answers a build's files
 * from its cache first, as `sw.js` does.
 * A module script runs once per document, so an entry loaded again announces nothing,
 * as in a browser.
 * @param {{ registry?: *, answers: Record<string, (migrateFrom: Array<string>, signal: AbortSignal) => *>, newest: string | undefined, served: Array<string>, cached?: Array<string>, mountFails?: Array<string>, bootFails?: Array<string>, full?: boolean, lock?: boolean, locks?: boolean, delays?: (ms: number) => number }} setup
 */
async function startPage(setup) {
    const caches = fakeCaches();
    globalThis.caches = caches;
    globalThis.Response = FakeResponse;
    if (setup.registry !== undefined) await writeRegistry(caches, ROOT, setup.registry);
    for (const version of setup.cached ?? []) {
        const store = await caches.open("vy-build-" + version);
        for (const file of manifestOf(version).files) await store.put(buildFileUrl(ROOT, version, file), new FakeResponse("code"));
        await store.put(buildFileUrl(ROOT, version, "build.json"), new FakeResponse(JSON.stringify(manifestOf(version))));
    }
    caches.quota.full = setup.full === true;
    const cachedVersion = (/** @type {string} */ url) => (setup.cached ?? []).find((v) => url.startsWith(buildFileUrl(ROOT, v, "")) && caches.stores.has("vy-build-" + v));
    globalThis.fetch = jest.fn(async (/** @type {string} */ url) => {
        if (url === new URL("build.json", ROOT).href) {
            if (setup.newest === undefined) throw new Error("offline");
            return new FakeResponse(JSON.stringify(manifestOf(setup.newest)));
        }
        const version = setup.served.find((v) => url.startsWith(buildFileUrl(ROOT, v, ""))) ?? cachedVersion(url);
        if (version === undefined) return new FakeResponse("not found", { status: 404 });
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
                        const engine = { version, migrateFrom, answer: await setup.answers[version](migrateFrom, signal), build: version, terminate: jest.fn() };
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

async function settle() {
    for (let i = 0; i < 200; i += 1) await new Promise((resolve) => { realSetTimeout(resolve, 5); });
}

/** @param {*} caches */
function buildCaches(caches) {
    return [...caches.stores.keys()].filter((name) => name.startsWith("vy-build-")).sort();
}

afterEach(() => {
    jest.restoreAllMocks();
    globalThis.sessionStorage.clear();
    delete globalThis.caches;
    delete globalThis.Response;
    delete globalThis.fetch;
});

const OPEN = () => ({ status: "open", joined: true });
const OFFLINE = () => ({ status: "stayed", storedVersion: "a", reason: "needs-vau-place", detail: "offline" });
const STAYS_AT = (/** @type {string} */ stored) => () => ({ status: "stayed", storedVersion: stored, reason: "other-version", detail: "" });
/** An update that runs until the starter ends its worker. */
const RUNS_LONG = (/** @type {Array<string>} */ _from, /** @type {AbortSignal} */ signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ status: "crashed", detail: "ended" }));
});

describe("the starter page", () => {
    test("with an update that needs vau.place offline: the old build opens, the new one only was tried, and both stay", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b" }, answers: { a: OPEN, b: OFFLINE }, newest: "b", served: ["a", "b"] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", ["a"]], ["a", []]]);
        expect(page.engines[0].terminate).toHaveBeenCalled();
        expect(page.engines[1].terminate).not.toHaveBeenCalled();
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "needs-vau-place" } });
        expect(buildCaches(page.caches)).toEqual(["vy-build-a", "vy-build-b"]);
    });

    test("with the update going through: the new build alone opens, and the old one's files go", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN, b: OPEN }, newest: "b", served: ["a", "b"] });
        expect(page.engines.map((e) => e.version)).toEqual(["b"]);
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "b", wasLive: ["a", "b"] });
        expect(buildCaches(page.caches)).toEqual(["vy-build-b"]);
    });

    test("a first visit opens the newest build, and downloads it whole", async () => {
        const page = await startPage({ answers: { b: OPEN }, newest: "b", served: ["b"] });
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "b", wasLive: ["b"] });
        expect([...page.caches.stores.get("vy-build-b")?.keys() ?? []]).toContain(buildFileUrl(ROOT, "b", "build.json"));
    });

    test("a new release is downloaded beside the running build, for the next start", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "c", served: ["a", "c"] });
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "a", next: "c", wasLive: ["a"] });
    });

    test("a release that was live here before is not taken as an update", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "b", wasLive: ["a", "b"] }, answers: { b: OPEN }, newest: "a", served: ["a", "b"] });
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "b", next: undefined });
        expect(buildCaches(page.caches)).toEqual(["vy-build-b"]);
    });

    test("the screens of the data's build failing: it says so, still downloads a fixed release, and the next start tries it", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: STAYS_AT("b"), b: OPEN }, newest: "c", served: ["b", "c"], mountFails: ["b"] });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("the screens of b did not load");
        expect(page.text()).toContain("Volodyslav c is downloaded");
        const registry = await readRegistry(page.caches, ROOT);
        expect(registry).toMatchObject({ live: "b", next: "c" });
        jest.restoreAllMocks();
        const again = await startPage({ registry, answers: { b: OPEN, c: OPEN }, newest: "c", served: ["b", "c"] });
        expect(again.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["c", ["b"]]]);
        expect(again.mounted).toEqual(["c"]);
    });

    test("the data's own engine failing: it says so, and still downloads a fixed release", async () => {
        const crashes = () => ({ status: "crashed", detail: "b fails on its data" });
        const page = await startPage({ registry: { ...emptyRegistry(), live: "b", wasLive: ["a", "b"] }, answers: { b: crashes }, newest: "c", served: ["b", "c"] });
        expect(page.text()).toContain("b fails on its data");
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "b", next: "c" });
        // Nothing is pruned while no engine has opened the data.
        expect(buildCaches(page.caches)).toEqual(["vy-build-b", "vy-build-c"]);
    });

    test("an update running long offers Skip for now, which ends its worker and opens the live build", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN, b: RUNS_LONG }, newest: "b", served: ["a", "b"],
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        expect(page.text()).toContain("Updating Volodyslav");
        const skip = [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip for now");
        expect(skip).toBeDefined();
        skip?.click();
        await settle();
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "skipped" } });
    });

    test("an update skipped just as it switched the data: the old build stays away, and the new one opens", async () => {
        const data = { stored: "a" };
        const b = (/** @type {Array<string>} */ from, /** @type {AbortSignal} */ signal) => (from.length === 0 ? OPEN() : new Promise((resolve) => {
            signal.addEventListener("abort", () => { data.stored = "b"; resolve({ status: "crashed", detail: "ended" }); });
        }));
        const a = () => (data.stored === "a" ? OPEN() : STAYS_AT(data.stored)());
        const page = await startPage({
            registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a, b }, newest: "b", served: ["a", "b"],
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip for now")?.click();
        await settle();
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", ["a"]], ["a", []], ["b", []]]);
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "b", next: undefined });
    });

    test("an update running long is never stopped by the starter itself", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN, b: RUNS_LONG }, newest: "b", served: ["a", "b"],
            delays: (ms) => (ms === 20000 ? 2 ** 31 - 1 : 1),
        });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("Updating Volodyslav");
    });

    test("an update whose entry does not load although its files are here: a failure of it, and the live build opens", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN }, newest: "b", served: ["a", "b"], bootFails: ["b"] });
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "error", detail: expect.stringContaining("did not load") } });
    });

    test("the data's build whose entry does not load: it says it could not start, with Try again, and never that files are missing", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: {}, newest: "a", served: ["a"], bootFails: ["a"] });
        expect(page.text()).toContain("Volodyslav could not start: The app's files of a did not load");
        expect(page.text()).not.toContain("clearing");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the storage full: the data's build still opens, the update too, and a note says the storage is full", async () => {
        const registry = { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] };
        const data = { stored: "a" };
        const b = (/** @type {Array<string>} */ from) => { if (from.includes(data.stored)) data.stored = "b"; return OPEN(); };
        const page = await startPage({ registry, answers: { a: OPEN, b }, newest: "c", served: ["a", "b", "c"], full: true });
        expect(page.mounted).toEqual(["b"]);
        expect(document.getElementById("volodyslav-storage-note")?.textContent).toContain("storage for Volodyslav is full");
        // Nothing could be written, so the next start tries b again, which opens its own data.
        expect(await readRegistry(page.caches, ROOT)).toEqual(registry);
        jest.restoreAllMocks();
        const again = await startPage({ registry, answers: { b }, newest: "b", served: ["a", "b"] });
        expect(again.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", ["a"]]]);
        expect(again.mounted).toEqual(["b"]);
    });

    test("the page the camera hop loads opens the data's build and leaves the update waiting", async () => {
        globalThis.history.replaceState(null, "", "/a/volodyslav/describe?request_identifier=camera_1");
        try {
            const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b", wasLive: ["a"] }, answers: { a: OPEN, b: OPEN }, newest: "b", served: ["a", "b"] });
            expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["a", []]]);
            expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: undefined });
        } finally {
            globalThis.history.replaceState(null, "", "/");
        }
    });

    test("a first visit offline: it says so, with Try again", async () => {
        const page = await startPage({ answers: {}, newest: undefined, served: [] });
        expect(page.text()).toContain("could not be fetched from vau.place");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the registry lost, offline: it is made again from the builds here, and the data's build opens", async () => {
        const page = await startPage({ answers: { a: OPEN, b: STAYS_AT("a") }, newest: undefined, served: [], cached: ["a", "b"] });
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a" });
    });

    test("the data's build missing here and on vau.place: it says so and opens nothing", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: {}, newest: "c", served: [] });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("the app's files of that version are neither in this browser nor could be fetched from vau.place");
        expect(page.text()).toContain("deletes every entry saved in this browser that has not reached vau.place yet");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("another tab holds the lock: no engine starts here, nothing waits for the lock, and the button starts afresh", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "a", served: ["a"], lock: false });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain("open in another tab");
        expect(page.request).toHaveBeenCalledTimes(1);
        expect(page.request).toHaveBeenCalledWith("volodyslav-engine", { ifAvailable: true }, expect.any(Function));
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Use it here"]);
    });

    test("the tab that held the lock waits for it on its next page", async () => {
        globalThis.sessionStorage.setItem("volodyslav-engine-tab", "1");
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "a", served: ["a"] });
        expect(page.request).toHaveBeenCalledWith("volodyslav-engine", { signal: expect.any(AbortSignal) }, expect.any(Function));
        expect(page.mounted).toEqual(["a"]);
    });

    test("a browser without Web Locks runs no engine", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "a", served: ["a"], locks: false });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain("one tab only");
    });
});
