/**
 * The starter page (`src/starter/starter.js`) over fake builds: it runs an engine only
 * while it holds the Web Lock, tries a waiting update first, opens the build of the
 * version the data is at, mounts only that one, and keeps every build the data may
 * need (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 */

import { announce } from "../src/starter/contract.js";
import { buildFileUrl, readRegistry, writeRegistry } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";

const ROOT = new URL("http://localhost/a/volodyslav/");

/** A minimal `Response`: jsdom has none. */
class FakeResponse {
    /** @param {string | null} body @param {{ status?: number }} [init] */
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; this.ok = this.status < 300; }
    async json() { return JSON.parse(String(this.body)); }
}

function fakeCaches() {
    /** @type {Map<string, Map<string, FakeResponse>>} */
    const stores = new Map();
    const cacheOf = (/** @type {string} */ name) => {
        const store = stores.get(name) ?? new Map();
        stores.set(name, store);
        return { match: async (/** @type {string} */ url) => store.get(url), put: async (/** @type {string} */ url, /** @type {*} */ r) => { store.set(url, r); } };
    };
    return {
        stores,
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
 * newest release `newest` and the builds `served` on the fake vau.place.
 * @param {{ registry?: *, answers: Record<string, (migrateFrom: Array<string>) => *>, newest: string, served: Array<string>, lock?: boolean, locks?: boolean }} setup
 */
async function startPage(setup) {
    const caches = fakeCaches();
    globalThis.caches = caches;
    globalThis.Response = FakeResponse;
    if (setup.registry !== undefined) await writeRegistry(caches, ROOT, setup.registry);
    globalThis.fetch = jest.fn(async (/** @type {string} */ url) => {
        if (url === new URL("build.json", ROOT).href) return new FakeResponse(JSON.stringify(manifestOf(setup.newest)));
        const version = setup.served.find((v) => url.startsWith(buildFileUrl(ROOT, v, "")));
        if (version === undefined) return new FakeResponse("not found", { status: 404 });
        return new FakeResponse(url.endsWith("build.json") ? JSON.stringify(manifestOf(version)) : "code");
    });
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
    jest.spyOn(document.head, "appendChild").mockImplementation((node) => {
        const src = node.src ?? "";
        const version = setup.served.find((v) => src.startsWith(buildFileUrl(ROOT, v, "")));
        queueMicrotask(() => {
            if (version === undefined) { node.dispatchEvent(new Event("error")); return; }
            if (src.includes("/boot-")) {
                announce("boot", version, {
                    openEngine: async (/** @type {Array<string>} */ migrateFrom) => {
                        const engine = { version, migrateFrom, answer: setup.answers[version](migrateFrom), build: version, terminate: jest.fn() };
                        engines.push(engine);
                        return engine;
                    },
                });
            } else {
                announce("main", version, { mount: async (/** @type {*} */ _root, /** @type {*} */ engine) => { mounted.push(engine.version); } });
            }
            node.dispatchEvent(new Event("load"));
        });
        return node;
    });
    jest.isolateModules(() => { require("../src/starter/starter.js"); });
    for (let i = 0; i < 200; i += 1) await new Promise((resolve) => { setTimeout(resolve, 5); });
    return { caches, engines, mounted, request, text: document.getElementById("root")?.textContent ?? "" };
}

afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.caches;
    delete globalThis.Response;
    delete globalThis.fetch;
});

const OPEN = () => ({ status: "open", joined: true });
const OFFLINE = () => ({ status: "stayed", storedVersion: "a", reason: "needs-vau-place", detail: "offline" });

describe("the starter page", () => {
    test("with an update that needs vau.place offline: the old build opens, the new one only was tried, and both stay", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b" }, answers: { a: OPEN, b: OFFLINE }, newest: "b", served: ["a", "b"] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([["b", ["a"]], ["a", []]]);
        expect(page.engines[0].terminate).toHaveBeenCalled();
        expect(page.engines[1].terminate).not.toHaveBeenCalled();
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "needs-vau-place" } });
        expect([...page.caches.stores.keys()].filter((name) => name.startsWith("vy-build-")).sort()).toEqual(["vy-build-a", "vy-build-b"]);
    });

    test("with the update going through: the new build alone opens, and the old one's files go", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a", next: "b" }, answers: { a: OPEN, b: OPEN }, newest: "b", served: ["a", "b"] });
        expect(page.engines.map((e) => e.version)).toEqual(["b"]);
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "b" });
        expect([...page.caches.stores.keys()].filter((name) => name.startsWith("vy-build-"))).toEqual(["vy-build-b"]);
    });

    test("a first visit opens the newest build, and downloads it whole", async () => {
        const page = await startPage({ answers: { b: OPEN }, newest: "b", served: ["b"] });
        expect(page.mounted).toEqual(["b"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "b" });
        expect([...page.caches.stores.get("vy-build-b")?.keys() ?? []]).toContain(buildFileUrl(ROOT, "b", "build.json"));
    });

    test("a new release is downloaded beside the running build, for the next start", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "c", served: ["a", "c"] });
        expect(page.mounted).toEqual(["a"]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: "a", next: "c" });
    });

    test("the data's build missing here and on vau.place: it says so and opens nothing", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: {}, newest: "c", served: [] });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text).toContain("the app's files of that version are not in this browser");
    });

    test("another tab holds the lock: no engine starts here", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "a", served: ["a"], lock: false });
        expect(page.engines).toEqual([]);
        expect(page.text).toContain("open in another tab");
        expect(page.request).toHaveBeenCalledWith("volodyslav-engine", { ifAvailable: true }, expect.any(Function));
    });

    test("a browser without Web Locks runs no engine", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: "a" }, answers: { a: OPEN }, newest: "a", served: ["a"], locks: false });
        expect(page.engines).toEqual([]);
        expect(page.text).toContain("one tab only");
    });
});
