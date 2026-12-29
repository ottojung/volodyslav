/**
 * A crash at any write of an update, then a new start as the starter makes it
 * (`docs/specs/skrynia-browser-runtime.md`, "Installing and updating the app").
 *
 * `v-b` migrates a database of `v-a`; every durable write from the chosen one on
 * fails, as if the browser were killed there, for each of its writes in turn. The next
 * start asks the old build first, with nothing to migrate from: it opens if the data is
 * still at `v-a`, and answers the stored version otherwise, whose build then opens.
 * Until the write that moves the replica pointer is done the data is at `v-a`, after it
 * at `v-b`, and every entry is there either way.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { openOrStay } = require("../src/browser/engine_open");
const { readStoredVersion } = require("../src/generators");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { entries, makeBrowserStorage, post, realWait, start, stop, switchTo } = require("./browser_update_helpers");

jest.setTimeout(3600000);

/**
 * Count the engine's durable writes, note the one that moves the replica pointer, and
 * make every write from the `crashAt`th on fail.
 * @param {*} engine
 */
function watchWrites(engine) {
    const control = { counting: true, count: 0, crashAt: Infinity, pointerAt: 0 };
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

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: async () => undefined });
}

/** One browser with entries saved by `v-a`. */
async function savedByA() {
    const world = await makeSkryniaWorld();
    const browser = makeBrowserStorage("a");
    const a = await start(world, browser, "v-a");
    for (let i = 0; i < 6; i += 1) await post(a, `note entry ${i}`);
    const saved = await entries(a);
    await stop(a);
    return { world, browser, saved };
}

/**
 * Start again as the starter does after a crash: the old build with nothing to migrate
 * from, then the build of the stored version if the old one stays away.
 * @param {*} world
 * @param {*} browser
 */
async function reopen(world, browser) {
    const a = await start(world, browser, "v-a");
    const answer = await open(a, "v-a", []);
    if (answer.status === "open") return a;
    await stop(a);
    expect(answer).toEqual({ status: "stayed", storedVersion: "v-b", reason: "other-version", detail: "", midway: false });
    const b = await start(world, browser, "v-b");
    expect(await open(b, "v-b", [])).toEqual({ status: "open" });
    return b;
}

describe("a crash at any write of an update", () => {
    test("leaves code and data at one version, and loses no entry", async () => {
        const clean = await savedByA();
        const b = await start(clean.world, clean.browser, "v-b");
        const control = watchWrites(b);
        expect(await open(b, "v-b", ["v-a"])).toEqual({ status: "open" });
        control.counting = false;
        expect(await entries(b)).toEqual(clean.saved);
        await stop(b);
        const { count: writes, pointerAt } = control;
        expect(pointerAt).toBeGreaterThan(1);

        // Every write of the update, from the first to the last.
        const points = Array.from({ length: writes }, (_, index) => index + 1);
        const outcomes = [];
        for (const crashAt of points) {
            const { world, browser, saved } = await savedByA();
            const crashing = await start(world, browser, "v-b");
            Object.assign(watchWrites(crashing), { crashAt });
            await open(crashing, "v-b", ["v-a"]).catch((error) => error);
            await stop(crashing).catch(() => undefined);
            const after = await reopen(world, browser);
            const opened = after.version;
            const shown = await entries(after);
            await stop(after);
            const stored = (await readStoredVersion(after.capabilities)).version;
            // The update is tried again, and goes through.
            const again = await start(world, browser, "v-b");
            const retried = await open(again, "v-b", ["v-a"]);
            const afterRetry = await entries(again);
            await stop(again);
            outcomes.push({
                crashAt, opened, stored,
                entriesKept: JSON.stringify(shown) === JSON.stringify(saved),
                retried: retried.status, keptAfterRetry: JSON.stringify(afterRetry) === JSON.stringify(saved),
            });
        }
        const expected = outcomes.map(({ crashAt }) => {
            const version = crashAt <= pointerAt ? "v-a" : "v-b";
            return { crashAt, opened: version, stored: version, entriesKept: true, retried: "open", keptAfterRetry: true };
        });
        expect(outcomes.length).toBeGreaterThan(pointerAt);
        expect(outcomes).toEqual(expected);
    });
});
