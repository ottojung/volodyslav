/**
 * Whether a browser database holds a value whose bytes were dropped (`stored_version.js`,
 * `holdsDroppedValue`), which tells a browser engine that a migration may need
 * vau.place (`backend/src/browser/engine_open.js`).
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { holdsDroppedValue } = require("../src/generators");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { nodeDefs } = require("./storage_limit_scenario");
const { dropPass, openBrowser, switchTo, sync, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

describe("holdsDroppedValue", () => {
    test("is false while every value's bytes are here, and true once one is dropped", async () => {
        const world = await makeSkryniaWorld();
        const engine = await openBrowser(world, "a", 1000);
        await withGraph(engine, nodeDefs(engine), async (graph) => {
            await graph.pull("big", ["p"]);
            await graph.pull("big", ["q"]);
        });
        await sync(engine);
        switchTo(engine);
        expect(await holdsDroppedValue(engine.capabilities)).toBe(false);
        engine.capabilities.datetime.advanceByDuration(fromDays(2));
        const pass = await dropPass(engine, 1);
        expect(pass?.dropped.value.count).toBeGreaterThan(0);
        switchTo(engine);
        expect(await holdsDroppedValue(engine.capabilities)).toBe(true);
    });
});
