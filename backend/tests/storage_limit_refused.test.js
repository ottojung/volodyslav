/**
 * A drop pass whose cache token vau.place refuses stops with a reason Settings shows
 * (`docs/specs/skrynia-local-storage-limit.md`, "What gets dropped, and when").
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { skryniaSync, storageLimit } = require("../src/generators/incremental_graph");
const skrynia = require("../src/skrynia");
const { makeSkryniaWorld, NO_MERGE_RULES } = require("./skrynia_helpers");
const { KEPT_LOCAL, bytesOf, capture, dropPass, openBrowser, sync, switchTo, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];

describe("a drop pass", () => {
    test("stops with cache-refused when vau.place refuses the cache token, and the report shows it", async () => {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1400);
        await withGraph(a, NODE_DEFS, async (graph) => { for (const name of ["n0", "n1", "n2"]) await graph.pull("note", [name]); });
        await capture(a, "2024-01/01/e1/photo.jpg", bytesOf(50000, 5));
        await sync(a);
        switchTo(a);
        const { store, settings } = await skryniaSync.openJoinedTransport(a.capabilities);
        await store.close();
        const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, settings.device);
        expect(admin.cache).toBeDefined();
        await world.client.operation("revokeGrant", { token: admin.cache.issuerToken, id: admin.cache.grantId });
        const result = await dropPass(a, 1);
        expect(result.stopped).toBe("cache-refused");
        // Journal ranges and media need no upload to the cache folder; only values wait for the token.
        expect(result.dropped.value.count).toBe(0);
        expect(result.dropped.value.bytes).toBe(0);
        const schedule = storageLimit.makeStorageLimitSchedule(a.capabilities, KEPT_LOCAL, NO_MERGE_RULES);
        await storageLimit.writeStorageLimit(a.capabilities, 1);
        switchTo(a);
        await schedule.tick();
        const report = await schedule.report();
        expect(report.over).toContain("cache-refused");
        expect(report.lastPass?.result.stopped).toBe("cache-refused");
    });
});
