/**
 * The starter's service worker (`src/starter/sw.js`), run in a sandbox that stands in
 * for a service worker's scope: each build's files come from that build's own cache,
 * pages from the starter's, and a new starter deletes only older starters' caches.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "src", "starter", "sw.js"), "utf8");
const SCOPE = "https://vau.place/a/volodyslav/";

/** A minimal `Response`. */
class FakeResponse {
    /** @param {unknown} body @param {{ status?: number }} [init] */
    constructor(body, init = {}) { this.body = body; this.status = init.status ?? 200; }
}

function sandbox() {
    /** @type {Map<string, Map<string, unknown>>} */
    const stores = new Map();
    /** @type {Record<string, (event: *) => void>} */
    const handlers = {};
    const fetched = [];
    /** @type {Array<{ url: string, cache: string | undefined }>} */
    const installed = [];
    const scope = {
        registration: { scope: SCOPE },
        skipWaiting: jest.fn(async () => undefined),
        clients: { claim: jest.fn(async () => undefined), get: async () => undefined, matchAll: async () => [] },
        addEventListener: (/** @type {string} */ type, /** @type {*} */ handler) => { handlers[type] = handler; },
        caches: {
            open: async (/** @type {string} */ name) => {
                const store = stores.get(name) ?? new Map();
                stores.set(name, store);
                return {
                    addAll: async (/** @type {Array<{ url: string, cache: string | undefined }>} */ requests) => {
                        for (const request of requests) { installed.push(request); store.set(request.url, "starter " + request.url); }
                    },
                };
            },
            match: async (/** @type {string} */ url, /** @type {*} */ { cacheName }) => stores.get(cacheName)?.get(url),
            keys: async () => [...stores.keys()],
            delete: async (/** @type {string} */ name) => stores.delete(name),
        },
        fetch: async (/** @type {*} */ request) => { fetched.push(request.url); return "network " + request.url; },
        URL,
        Request: class FakeRequest {
            /** @param {string} url @param {{ cache?: string }} [init] */
            constructor(url, init = {}) { this.url = url; this.cache = init.cache; }
        },
        Response: FakeResponse,
        // jsdom has none; no test here asks a tab for an answer.
        MessageChannel: class FakeChannel {},
        setTimeout,
        clearTimeout,
        Uint8Array,
    };
    vm.runInNewContext(SOURCE, scope);
    return { scope, stores, handlers, fetched, installed };
}

/** @param {*} handler @param {{ url: string, mode?: string, method?: string }} request */
async function fetchEvent(handler, request) {
    let answer;
    handler({ request: { method: "GET", mode: "cors", ...request }, clientId: "", resultingClientId: "", respondWith: (/** @type {*} */ promise) => { answer = promise; } });
    return answer === undefined ? undefined : await answer;
}

describe("the starter's service worker", () => {
    test("serves a build's file from that build's cache, and from the network when it lacks it", async () => {
        const { stores, handlers, fetched } = sandbox();
        const url = SCOPE + "b/v1/assets/main-1.js";
        stores.set("vy-build-v1", new Map([[url, "cached main"]]));
        expect(await fetchEvent(handlers.fetch, { url })).toBe("cached main");
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "b/v2/assets/main-2.js" })).toBe("network " + SCOPE + "b/v2/assets/main-2.js");
        expect(fetched).toEqual([SCOPE + "b/v2/assets/main-2.js"]);
        // No cache is made for a build only asked for.
        expect([...stores.keys()]).toEqual(["vy-build-v1"]);
    });

    test("answers every page in its scope with the starter, offline too", async () => {
        const { handlers } = sandbox();
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "entry/abc", mode: "navigate" })).toBe("starter " + SCOPE + "index.html");
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "choose.js" })).toBe("starter " + SCOPE + "choose.js");
    });

    test("stores every starter file fetched past the HTTP cache", async () => {
        const { handlers, installed } = sandbox();
        let done;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { done = promise; } });
        await done;
        expect(installed.map((request) => request.url)).toEqual(["index.html", "starter.js", "choose.js", "registry.js", "mount.js", "contract.js", "manifest.json", "icon-192.png", "icon-512.png"].map((file) => SCOPE + file));
        expect(installed.every((request) => request.cache === "reload")).toBe(true);
    });

    test("leaves the newest release's build.json, vau.place and other sites to the network", async () => {
        const { handlers } = sandbox();
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "build.json" })).toBeUndefined();
        expect(await fetchEvent(handlers.fetch, { url: "https://vau.place/_skrynia/" })).toBeUndefined();
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "b/v1/x.js", method: "POST" })).toBeUndefined();
    });

    test("a new starter takes over and deletes only older starters' caches", async () => {
        const { scope, stores, handlers } = sandbox();
        for (const name of ["vy-starter-old", "vy-build-v1", "vy-build-v2", "vy-registry"]) stores.set(name, new Map());
        let installed;
        handlers.install({ waitUntil: (/** @type {Promise<void>} */ promise) => { installed = promise; } });
        await installed;
        let activated;
        handlers.activate({ waitUntil: (/** @type {Promise<void>} */ promise) => { activated = promise; } });
        await activated;
        expect([...stores.keys()].sort()).toEqual(["vy-build-v1", "vy-build-v2", "vy-registry", "vy-starter-__STARTER_HASH__"]);
        expect(scope.skipWaiting).toHaveBeenCalled();
        expect(scope.clients.claim).toHaveBeenCalled();
    });

    test("with no tab running the engine, an element's request under api/ goes to the network", async () => {
        const { handlers } = sandbox();
        expect(await fetchEvent(handlers.fetch, { url: SCOPE + "api/assets/x.jpg" })).toBe("network " + SCOPE + "api/assets/x.jpg");
    });
});
