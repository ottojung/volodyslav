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
import { A, B, C, D, OFFLINE, OPEN, ROOT, RUNS_LONG, STAYS_AT, buildCaches, settle, startPage } from "./starter_page_helpers.js";

afterEach(() => {
    jest.restoreAllMocks();
    globalThis.sessionStorage.clear();
    delete globalThis.caches;
    delete globalThis.Response;
    delete globalThis.fetch;
});

/**
 * The signal each fetch of a file of `version`'s, past its `build.json`, was given.
 * @param {string} version
 * @returns {Array<AbortSignal>}
 */
function signalsOfFilesOf(version) {
    return jest.mocked(globalThis.fetch).mock.calls
        .filter(([url]) => String(url).startsWith(buildFileUrl(ROOT, version, "")) && !String(url).includes("build.json"))
        .map(([, init]) => init?.signal)
        .filter((signal) => signal instanceof AbortSignal);
}

describe("the starter page", () => {
    test("with an update that needs vau.place offline: the old build opens, the new one only was tried, and both stay", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OFFLINE }, newest: B, served: [A, B] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[B, [A]], [A, []]]);
        expect(page.engines[0].terminate).toHaveBeenCalled();
        expect(page.engines[1].terminate).not.toHaveBeenCalled();
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: B, failure: { version: B, reason: "needs-vau-place" } });
        expect(buildCaches(page.caches)).toEqual(["vy-build-" + A, "vy-build-" + B]);
    });

    test("with the update going through: the new build alone opens, and the old one's files go", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: B, served: [A, B] });
        expect(page.engines.map((e) => e.version)).toEqual([B]);
        expect(page.mounted).toEqual([B]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: B, checked: { version: B, atMillis: expect.any(Number) } });
        expect(buildCaches(page.caches)).toEqual(["vy-build-" + B]);
    });

    test("a first visit opens the newest build, and downloads it whole", async () => {
        const page = await startPage({ answers: { [B]: OPEN }, newest: B, served: [B] });
        expect(page.mounted).toEqual([B]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: B, checked: { version: B, atMillis: expect.any(Number) } });
        expect([...page.caches.stores.get("vy-build-" + B)?.keys() ?? []]).toContain(buildFileUrl(ROOT, B, "build.json"));
    });

    test("a new release is downloaded beside the running build, for the next start", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: C, served: [A, C] });
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toEqual({ ...emptyRegistry(), live: A, next: C, checked: { version: A, atMillis: expect.any(Number) } });
    });

    test("a damaged file of the live build that stops nothing is fetched again by the look, at most once a day", async () => {
        const fileOf = async (/** @type {*} */ page) => await page.caches.stores.get("vy-build-" + A)?.get(buildFileUrl(ROOT, A, `main-${A}.js`))?.text();
        const now = performance.timeOrigin + performance.now();
        const recent = await startPage({ registry: { ...emptyRegistry(), live: A, checked: { version: A, atMillis: now } }, answers: { [A]: OPEN }, newest: A, served: [A], cached: [A], wrongBytes: [A] });
        expect(recent.mounted).toEqual([A]);
        expect(await fileOf(recent)).toBe("other bytes");
        jest.restoreAllMocks();
        const due = await startPage({ registry: { ...emptyRegistry(), live: A, checked: { version: A, atMillis: now - 25 * 60 * 60 * 1000 } }, answers: { [A]: OPEN }, newest: A, served: [A], cached: [A], wrongBytes: [A] });
        expect(due.mounted).toEqual([A]);
        expect(await fileOf(due)).toBe("code");
        expect((await readRegistry(due.caches, ROOT)).checked).toEqual({ version: A, atMillis: expect.any(Number) });
    });

    test("a release older than live is not taken as an update", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: B }, answers: { [B]: OPEN }, newest: A, served: [A, B] });
        expect(page.mounted).toEqual([B]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: B, next: undefined });
        expect(buildCaches(page.caches)).toEqual(["vy-build-" + B]);
    });

    test("the screens of the data's build failing: it says so, still downloads a fixed release, and the next start tries it", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: STAYS_AT(B), [B]: OPEN }, newest: C, served: [B, C], mountFails: [B] });
        expect(page.mounted).toEqual([]);
        // Plain words first; the browser's own text only as the details line.
        const lines = [...document.querySelectorAll("#root p")].map((p) => p.textContent);
        expect(lines[0]).toBe(`Volodyslav could not start: the screens of this version (${B}) did not load. Nothing saved is lost.`);
        expect(lines[1]).toContain("looks for a fixed version on vau.place");
        expect(lines[2]).toBe("Details: Error: the screens fail to load");
        expect(page.text()).toContain(`Volodyslav ${C} is downloaded`);
        const registry = await readRegistry(page.caches, ROOT);
        expect(registry).toMatchObject({ live: B, next: C });
        jest.restoreAllMocks();
        const again = await startPage({ registry, answers: { [B]: OPEN, [C]: OPEN }, newest: C, served: [B, C] });
        expect(again.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[C, [B]]]);
        expect(again.mounted).toEqual([C]);
    });

    test("the data's own engine failing: it says so, and still downloads a fixed release", async () => {
        const crashes = () => ({ status: "crashed", detail: "b fails on its data" });
        const page = await startPage({ registry: { ...emptyRegistry(), live: B }, answers: { [B]: crashes }, newest: C, served: [B, C] });
        expect(page.text()).toContain("b fails on its data");
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: B, next: C });
        // Nothing is pruned while no engine has opened the data.
        expect(buildCaches(page.caches)).toEqual(["vy-build-" + B, "vy-build-" + C]);
    });

    test("an update running long offers Skip for now, which ends its worker and opens the live build", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: RUNS_LONG }, newest: B, served: [A, B],
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        expect(page.text()).toContain("Updating Volodyslav");
        const skip = [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip for now");
        expect(skip).toBeDefined();
        skip?.click();
        await settle();
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: B, failure: { version: B, reason: "skipped" } });
    });

    test("Skip for now during the update's download ends the download, and opens the live build", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: B, served: [A, B],
            slow: { version: B, until: new Promise(() => {}) },
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        expect(page.text()).toContain("Updating Volodyslav");
        [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip for now")?.click();
        await settle();
        expect(page.engines.map((e) => e.version)).toEqual([A]);
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: B, failure: { version: B, reason: "skipped" } });
    });

    test("a fetch of the update's download that stalls is ended, also the try's own, and the live build opens", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: B, served: [A, B],
            slow: { version: B, until: new Promise(() => {}) },
            // Two minutes with nothing arriving pass at once; no Skip is offered.
            delays: (ms) => (ms === 2 * 60 * 1000 ? 1 : ms >= 20000 ? 2 ** 31 - 1 : ms),
        });
        await settle();
        expect(page.mounted).toEqual([A]);
        const signals = signalsOfFilesOf(B);
        expect(signals.length).toBeGreaterThan(1);
        expect(signals.every((signal) => signal.aborted)).toBe(true);
    });

    test("an update skipped just as it switched the data: the old build stays away, and the new one opens", async () => {
        const data = { stored: A };
        const b = (/** @type {Array<string>} */ from, /** @type {AbortSignal} */ signal) => (from.length === 0 ? OPEN() : new Promise((resolve) => {
            signal.addEventListener("abort", () => { data.stored = B; resolve({ status: "crashed", detail: "ended" }); });
        }));
        const a = () => (data.stored === A ? OPEN() : STAYS_AT(data.stored)());
        const page = await startPage({
            registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: a, [B]: b }, newest: B, served: [A, B],
            delays: (ms) => (ms === 20000 ? 1 : ms > 20000 ? 2 ** 31 - 1 : ms),
        });
        [...document.querySelectorAll("button")].find((button) => button.textContent === "Skip for now")?.click();
        await settle();
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[B, [A]], [A, []], [B, []]]);
        expect(page.mounted).toEqual([B]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: B, next: undefined });
    });

    test("the data's own open running long says so with Try again, and nothing to skip", async () => {
        const page = await startPage({
            registry: { ...emptyRegistry(), live: A }, answers: { [A]: () => new Promise(() => {}) }, newest: A, served: [A],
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
            registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: RUNS_LONG }, newest: B, served: [A, B],
            delays: (ms) => (ms === 20000 ? 2 ** 31 - 1 : 1),
        });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("Updating Volodyslav");
    });

    test("an update whose entry does not load although its files are here: a failure of it, and the live build opens", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN }, newest: B, served: [A, B], bootFails: [B] });
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: B, failure: { version: B, reason: "error", detail: expect.stringContaining("did not load") } });
    });

    test("the data's build whose entry does not load: it says it could not start, with Try again, and never that files are missing", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: {}, newest: A, served: [A], bootFails: [A] });
        expect(page.text()).toContain(`Volodyslav could not start: The app's files of ${A} did not load. Nothing saved is lost.`);
        expect(page.text()).toContain("looks for a fixed version on vau.place");
        // No file's address: the browser's own text says nothing more.
        expect(page.text()).not.toContain("http");
        expect(page.text()).not.toContain("clearing");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the data's build whose engine worker stops as it starts: it says so, that nothing saved is lost and that a fix is looked for", async () => {
        const stops = () => ({ status: "crashed", detail: `The engine of Volodyslav ${A} stopped as it started (Uncaught Error: damaged). Nothing saved is lost.` });
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: stops }, newest: A, served: [A] });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain(`Volodyslav could not start: The engine of Volodyslav ${A} stopped as it started (Uncaught Error: damaged). Nothing saved is lost.`);
        expect(page.text()).toContain("looks for a fixed version on vau.place, and tries it when you press Try again");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the data's build here with its build.json damaged, offline: its files are said to be here, to be checked once online", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: undefined, served: [], cached: [A], brokenManifest: [A] });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain(`The app's files of that version are in this browser, but this browser's copy of them needs checking against vau.place`);
        expect(page.text()).not.toContain("neither in this browser");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the page the camera hop loads opens the data's build and leaves the update waiting", async () => {
        globalThis.history.replaceState(null, "", "/a/volodyslav/describe?request_identifier=camera_1");
        try {
            const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: B, served: [A, B] });
            expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[A, []]]);
            expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: B, failure: undefined });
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
        const page = await startPage({ answers: { [A]: OPEN, [B]: STAYS_AT(A) }, newest: undefined, served: [], cached: [A, B] });
        expect(page.mounted).toEqual([A]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A });
    });

    test("the registry and every build gone: the newest release updates the older data at once", async () => {
        const [older, newest] = ["v0.1.0-3-gaaaaaaa", "v0.1.0-5-gbbbbbbb"];
        const updates = (/** @type {Array<string>} */ from) => (from.includes(older) ? OPEN() : STAYS_AT(older)());
        const page = await startPage({ answers: { [older]: OPEN, [newest]: updates }, newest, served: [older, newest] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[newest, []], [newest, [older]]]);
        expect(page.mounted).toEqual([newest]);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: newest, next: undefined });
    });

    test("every file gone but the caches' names, the newest release broken: a name alone is no build here, and nothing opens", async () => {
        const page = await startPage({ answers: { [C]: OPEN }, newest: D, served: [C, D], named: [C, D], bootFails: [D] });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain(`Volodyslav could not start: The app's files of ${D} did not load`);
    });

    test("an update runs only from its whole cache, every file checked: a file of other bytes is fetched again before it is tried", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: B, served: [A, B], cached: [A, B], wrongBytes: [B] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[B, [A]]]);
        expect(page.mounted).toEqual([B]);
        expect(await page.caches.stores.get("vy-build-" + B)?.get(buildFileUrl(ROOT, B, `boot-${B}.js`))?.text()).toBe("code");
    });

    test("an update whose files can't be made whole and checked is not tried, and the data's build opens", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A, next: B }, answers: { [A]: OPEN, [B]: OPEN }, newest: undefined, served: [A], cached: [A, B], wrongBytes: [B], unfetchable: [B] });
        expect(page.engines.map((e) => [e.version, e.migrateFrom])).toEqual([[A, []]]);
        expect(page.mounted).toEqual([A]);
    });

    test("an engine of another build than the folder it came from is never mounted", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: A, served: [A], cached: [A], engineOf: { [A]: B } });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain(`The engine of ${A} is of another build (${B})`);
    });

    test("the newest release broken and nothing else known here: the page says it could not start, and never offers that build as the fix", async () => {
        const page = await startPage({ answers: {}, newest: D, served: [C, D], bootFails: [D] });
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain(`Volodyslav could not start: The app's files of ${D} did not load`);
        expect(page.text()).not.toContain("is downloaded");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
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
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: {}, newest: C, served: [] });
        expect(page.engines).toEqual([]);
        expect(page.mounted).toEqual([]);
        expect(page.text()).toContain("the app's files of that version are neither in this browser nor could be fetched from vau.place");
        expect(page.text()).toContain("deletes every entry saved in this browser that has not reached vau.place yet");
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Try again"]);
    });

    test("the data's build missing: the page keeps looking for updates, and Try again tries the update", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: {}, newest: C, served: [C] });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain("neither in this browser nor could be fetched from vau.place");
        expect(page.text()).toContain(`Volodyslav ${C} is downloaded, and is tried when you start again.`);
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: C, retry: false });
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        [...document.querySelectorAll("button")].find((button) => button.textContent === "Try again")?.click();
        await settle();
        expect(await readRegistry(page.caches, ROOT)).toMatchObject({ live: A, next: C, retry: true });
    });

    test("another tab holds the lock: no engine starts here, nothing waits for the lock, and the button starts afresh", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: A, served: [A], lock: false });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain("open in another tab");
        expect(page.request).toHaveBeenCalledTimes(1);
        expect(page.request).toHaveBeenCalledWith("volodyslav-engine", { ifAvailable: true }, expect.any(Function));
        expect([...document.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Use it here"]);
    });

    test("the tab that held the lock waits for it on its next page", async () => {
        globalThis.sessionStorage.setItem("volodyslav-engine-tab", "1");
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: A, served: [A] });
        expect(page.request).toHaveBeenCalledWith("volodyslav-engine", { signal: expect.any(AbortSignal) }, expect.any(Function));
        expect(page.mounted).toEqual([A]);
    });

    test("a browser without Web Locks runs no engine", async () => {
        const page = await startPage({ registry: { ...emptyRegistry(), live: A }, answers: { [A]: OPEN }, newest: A, served: [A], locks: false });
        expect(page.engines).toEqual([]);
        expect(page.text()).toContain("one tab only");
    });
});
