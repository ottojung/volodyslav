/**
 * Repeated drop passes, fetch-backs and synchronizations keep no more in memory
 * (`docs/specs/skrynia-local-storage-limit.md`, "Memory"). The test round of Dec 27
 * saw a browser's renderer grow from 245 to 444 MB in an hour of light use. In the
 * engine itself, measured here after garbage collection, the heap levels off within a
 * few cycles and then stays put.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const v8 = require("v8");
const vm = require("vm");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { bytesOf, capture, dropPass, openBrowser, requestAsset, sync, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + " " + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];
const NAMES = Array.from({ length: 30 }, (_, i) => "n" + String(i));
const PHOTOS = Array.from({ length: 10 }, (_, i) => `2024-01/01/e${i}/p${i}.jpg`);

v8.setFlagsFromString("--expose-gc");
const collect = vm.runInNewContext("gc");

/** The heap after garbage collection, in bytes. */
function heapAfterCollection() {
    // The mocked capabilities record every call's arguments; in a browser nothing does.
    jest.clearAllMocks();
    collect();
    collect();
    return process.memoryUsage().heapUsed;
}

describe("memory over many drop passes and fetch-backs", () => {
    test("levels off: the heap after collection stops growing", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        await withGraph(a, NODE_DEFS, async (graph) => { for (const name of NAMES) await graph.pull("note", [name]); });
        for (let i = 0; i < PHOTOS.length; i += 1) await capture(a, PHOTOS[i], bytesOf(400000, i));
        await sync(a);
        /** @type {Array<number>} */
        const heaps = [];
        for (let cycle = 0; cycle < 24; cycle += 1) {
            a.capabilities.datetime.advanceByDuration(fromDays(2));
            const pass = await dropPass(a, 1);
            expect(pass.dropped.value.count).toBe(NAMES.length);
            await withGraph(a, NODE_DEFS, async (graph) => { for (const name of NAMES) await graph.pull("note", [name]); });
            for (const photo of PHOTOS) expect((await requestAsset(a, photo)).status).toBe(200);
            if (cycle % 6 === 0) await sync(a);
            heaps.push(heapAfterCollection());
        }
        // Each cycle drops and fetches back about 2 MB; a leak of even a tenth of that
        // would add 2 MB over the last 16 cycles.
        const settled = heaps[8] ?? 0;
        const growth = Math.max(...heaps.slice(8)) - settled;
        expect(growth).toBeLessThan(2 * 1000 * 1000);
    });
});
