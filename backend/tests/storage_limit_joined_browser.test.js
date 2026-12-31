/**
 * A browser that joins and gets its history by syncing can drop that history
 * (`docs/specs/skrynia-local-storage-limit.md`, "What may be dropped"). A Journal row
 * or a value counts as synced only when this device's own published state covers it,
 * and a synchronization publishes before it imports, so until the browser's next
 * synchronization nothing it imported counted: the test round of Dec 27 saw a browser
 * holding 4,017 synced entries with nothing droppable. A browser now publishes what it
 * imported at the end of the same synchronization.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { skryniaSync, storageLimit } = require("../src/generators/incremental_graph");
const skrynia = require("../src/skrynia");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld, NO_MERGE_RULES } = require("./skrynia_helpers");
const { KEPT_LOCAL, dropPass, openBrowser, sync, switchTo, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [
    {
        output: "note(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + " " + "n".repeat(6000) }),
        isDeterministic: false, hasSideEffects: false,
    },
    {
        // Two of these make the first publish seal a segment, so old Journal rows count as synced.
        output: "big(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(600 * 1024) }),
        isDeterministic: false, hasSideEffects: false,
    },
];

/** How many authors this engine's last confirmed published state covers. @param {*} engine */
async function publishedAuthorCount(engine) {
    switchTo(engine);
    const { store } = await skryniaSync.openJoinedTransport(engine.capabilities);
    try {
        const record = await store.readPublished();
        return record === undefined ? [] : Object.keys(skrynia.parseDeviceState(skrynia.utf8(record.stateText)).authors).length;
    } finally {
        await store.close();
    }
}

describe("a browser that joined and synced another's history", () => {
    test("publishes what it imported in the same synchronization, and can drop it", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        await withGraph(a, NODE_DEFS, async (graph) => {
            for (let i = 0; i < 8; i += 1) await graph.pull("note", ["a" + String(i)]);
            await graph.pull("big", ["p"]);
            await graph.pull("big", ["q"]);
        });
        await sync(a);

        const b = await openBrowser(world, "b", 5000);
        await withGraph(b, NODE_DEFS, async (graph) => { await graph.pull("note", ["b0"]); });
        await sync(b);
        // Its own records and the ones it imported from a.
        expect(await publishedAuthorCount(b)).toBe(2);
        b.capabilities.datetime.advanceByDuration(fromDays(2));
        switchTo(b);
        const report = await storageLimit.makeStorageLimitSchedule(b.capabilities, KEPT_LOCAL, NO_MERGE_RULES).report();
        expect(report.counted.droppableBytes).toBeGreaterThan(8 * 6000);
        const pass = await dropPass(b, 1);
        expect(pass.dropped.value.count).toBeGreaterThanOrEqual(8);

        // Once its inactive replica has caught up, at a later import, a's Journal runs go too.
        await withGraph(a, NODE_DEFS, async (graph) => { await graph.pull("note", ["a9"]); });
        await sync(a);
        await sync(b);
        b.capabilities.datetime.advanceByDuration(fromDays(2));
        const later = await dropPass(b, 1);
        expect(later.dropped.journal.count).toBeGreaterThan(0);
        // What b reads back is what a wrote.
        await withGraph(b, NODE_DEFS, async (graph) => {
            for (let i = 0; i < 8; i += 1) {
                expect((await graph.pull("note", ["a" + String(i)])).description).toBe("a" + String(i) + " " + "n".repeat(6000));
            }
        });
    });
});
