/**
 * A publish that stopped after storing an object, before marking it uploaded, sends
 * that object's bytes no second time when it resumes (`skrynia_sync/publish.js`). The
 * test round of Dec 28 saw the retry after a crash send a stored segment again.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, skryniaSync } = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(120000);

const NODE_DEFS = [{
    output: "big(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(20000) }),
    isDeterministic: false, hasSideEffects: false,
}];

test("a resumed publish looks up the object it may have stored before sending it", async () => {
    /** @type {((request: { op: string, key?: string }) => string | undefined) | undefined} */
    let inject = undefined;
    const world = await makeSkryniaWorld({ faults: (request) => (inject === undefined ? undefined : inject(request)) });
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    await joinHost(capabilities, world, "host");
    const db = await getRootDatabase(capabilities);
    try {
        await (await createIncrementalGraph(capabilities, db, NODE_DEFS)).pull("big", ["a"]);
    } finally {
        await db.close();
    }

    // The first segment's create commits and its reply is lost, and so is the head that
    // would settle it: the publish stops with the object stored and still in its outbox.
    /** @type {string | undefined} */
    let stored = undefined;
    inject = ({ op, key }) => {
        if (key === undefined || !key.includes("/s/")) return undefined;
        if (op === "create" && stored === undefined) {
            stored = key;
            return "lose-reply-after-commit";
        }
        return op === "head" && key === stored ? "lose-reply-before-commit" : undefined;
    };
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await expect(skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions())).rejects.toThrow();
    expect(stored).toBeDefined();
    expect(world.store.peek(stored ?? "")).toBeDefined();

    /** @type {Array<string>} */
    const creates = [];
    inject = ({ op, key }) => {
        if (op === "create" && key !== undefined) creates.push(key);
        return undefined;
    };
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions());
    expect(creates).not.toContain(stored);
});
