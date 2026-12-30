/**
 * The starter page (`src/starter/starter.js`) over fake builds: it runs an engine only
 * while it holds the Web Lock, tries a waiting update first, opens the build of the
 * version the data is at, mounts only that one, keeps every build the data may need,
 * still looks for a fixed release when nothing could start, and still opens the data's
 * build when the storage is full (`docs/specs/skrynia-browser-runtime.md`, "Installing
 * and updating the app").
 */

import { readRegistry, buildFileUrl } from "../src/starter/registry.js";
import { emptyRegistry } from "../src/starter/choose.js";
import { OFFLINE, OPEN, ROOT, RUNS_LONG, STAYS_AT, buildCaches, settle, startPage } from "./starter_page_helpers.js";

afterEach(() => {
    jest.restoreAllMocks();
    globalThis.sessionStorage.clear();
    delete globalThis.caches;
    delete globalThis.Response;
    delete globalThis.fetch;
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
        // Plain words first; the browser's own text only as the details line.
        const lines = [...document.querySelectorAll("#root p")].map((p) => p.textContent);
        expect(lines[0]).toBe("Volodyslav could not start: the screens of this version (b) did not load. Nothing saved is lost.");
        expect(lines[1]).toContain("looks for a fixed version on vau.place");
        expect(lines[2]).toBe("Details: Error: the screens fail to load");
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

    test("the data's own open running long says so with Try again, and nothing to skip", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: "a", wasLive: ["a"] }, answers: { a: () => new Promise(() => {}) }, newest: "a", served: ["a"],
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        expect(page.text()).toContain("taking a long time to open");
        const buttons = [...document.querySelectorAll("button")].map((button) => button.textContent);
        expect(buttons).toEqual(["Try again"]);
        expect(page.mounted).toEqual([]);
    });

    test("a registry made again whose newest build crashes: the data's own build here still opens", async () => {
        const [older, broken] = ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gbbbbbbb"];
        const crashes = () => ({ status: "crashed", detail: "The engine stopped." });
        const page = await startPage({ answers: { [older]: OPEN, [broken]: crashes }, newest: broken, served: [], cached: [older, broken] });
        expect(page.engines.map((e) => e.version)).toEqual([broken, older]);
        expect(page.mounted).toEqual([older]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: older });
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

    test("the registry and every build gone (as WebKit's automation sessions lose them): the newest release updates the older data at once", async () => {
        const [older, newest] = ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gbbbbbbb"];
        const updates = (/** @type {Array<string>} */ from) => (from.includes(older) ? OPEN() : STAYS_AT(older)());
        const page = await startPage({ answers: { [older]: OPEN, [newest]: updates }, newest, served: [older, newest] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[newest, []], [newest, [older]]]);
        expect(page.mounted).toEqual([newest]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: newest, next: undefined, wasLive: [older, newest] });
    });

    test("the registry gone on the camera hop's page: the data's build opens, and the update waits for a start of its own", async () => {
        globalThis.history.replaceState(null, "", "/a/volodyslav/describe?request_identifier=camera_1");
        try {
            const [older, newest] = ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gbbbbbbb"];
            const page = await startPage({ answers: { [older]: OPEN, [newest]: STAYS_AT(older) }, newest, served: [older, newest] });
            expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[newest, []], [older, []]]);
            expect(page.mounted).toEqual([older]);
            expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: older, next: newest, failure: undefined });
        } finally {
            globalThis.history.replaceState(null, "", "/");
        }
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
