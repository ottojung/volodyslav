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
const { entries, makeBrowserStorage, post, realWait, start, stop, switchTo, watchWrites } = require("./browser_update_helpers");

jest.setTimeout(3600000);

/** @param {*} engine @param {string} own @param {Array<string>} migrateFrom */
async function open(engine, own, migrateFrom) {
    switchTo(engine);
    return await openOrStay(engine.capabilities, { own, migrateFrom, wait: realWait, beforeOpen: engine.prepare });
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
    expect(answer).toEqual({ status: "stayed", storedVersion: "v-b", reason: "other-version", detail: "" });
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
        expect(control.pointerWrites).toBe(1);

        // Every write of the update, from the first to the last.
        const points = Array.from({ length: writes }, (_, index) => index + 1);
        const outcomes = [];
        let failedAfterSwitch = 0;
        for (const crashAt of points) {
            const { world, browser, saved } = await savedByA();
            const crashing = await start(world, browser, "v-b");
            Object.assign(watchWrites(crashing), { crashAt });
            const answered = await open(crashing, "v-b", ["v-a"]).then((answer) => answer.status, () => "threw");
            if (answered === "failed") failedAfterSwitch += 1;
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
                // Before the switch the update stays away; after it, an engine whose
                // start failed says so rather than open.
                answered: crashAt <= pointerAt ? answered : answered === "failed" || answered === "open",
                entriesKept: JSON.stringify(shown) === JSON.stringify(saved),
                retried: retried.status, keptAfterRetry: JSON.stringify(afterRetry) === JSON.stringify(saved),
            });
        }
        const expected = outcomes.map(({ crashAt }) => {
            const version = crashAt <= pointerAt ? "v-a" : "v-b";
            return { crashAt, opened: version, stored: version, answered: crashAt <= pointerAt ? "stayed" : true, entriesKept: true, retried: "open", keptAfterRetry: true };
        });
        expect(outcomes.length).toBeGreaterThan(pointerAt);
        expect(outcomes).toEqual(expected);
        expect(failedAfterSwitch).toBeGreaterThan(0);
    });
});

describe("a start of the data's own build that fails", () => {
    test("answers failed at every start until one goes through, and never opens on it", async () => {
        const { world, browser, saved } = await savedByA();
        for (let i = 0; i < 2; i += 1) {
            const a = await start(world, browser, "v-a");
            a.capabilities.interface.ensureInitialized = () => Promise.reject(new Error("the graph did not start"));
            expect(await open(a, "v-a", [])).toEqual({ status: "failed", reason: "error", detail: "the graph did not start" });
            await stop(a);
            expect((await readStoredVersion(a.capabilities)).version).toBe("v-a");
        }
        const a = await start(world, browser, "v-a");
        expect(await open(a, "v-a", [])).toEqual({ status: "open" });
        expect(await entries(a)).toEqual(saved);
        await stop(a);
    });

    test("says when it failed for a full storage, so the page can say how to free it", async () => {
        const { world, browser } = await savedByA();
        const a = await start(world, browser, "v-a");
        a.capabilities.interface.ensureInitialized = () => Promise.reject(Object.assign(new Error(""), { name: "QuotaExceededError" }));
        expect(await open(a, "v-a", [])).toEqual({ status: "failed", reason: "storage-full", detail: "This browser's storage is full." });
        await stop(a);
    });
});
