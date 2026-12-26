/**
 * A graph on a browser database brings a dropped value back from this browser's cache
 * folder on vau.place (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without
 * holding the graph lock"), through the source `valueCache.makeMissingDataSource` gives
 * it: the value is fetched, checked and written back while the graph stays open, and
 * offline the read says it needs vau.place.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, isNeedsVauPlaceError, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { GrantTransportError } = require("../src/skrynia/errors");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

function bigValue(mark) {
    return { type: "entry_description", description: mark.repeat(10 * 1024) };
}

const NODE_DEFS = [
    { output: "big(x)", inputs: [], computor: async (_i, _o, b) => bigValue(String(b[0])), isDeterministic: false, hasSideEffects: false },
];

/** A joined browser that computed `big(a)`, synchronized, and dropped its value. */
async function browserWithDroppedValue() {
    const world = await makeSkryniaWorld();
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    await joinHost(capabilities, world, "host");
    let db = await getRootDatabase(capabilities);
    await (await createIncrementalGraph(capabilities, db, NODE_DEFS)).pull("big", ["a"]);
    await db.close();
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions());
    db = await getRootDatabase(capabilities);
    const [sha] = [...(await db.browserStorage().namedValueBlobs()).keys()];
    await db.close();
    expect(await valueCache.dropBlob(capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
    db = await getRootDatabase(capabilities);
    const graph = await createIncrementalGraph(capabilities, db, NODE_DEFS, valueCache.makeMissingDataSource(capabilities, db));
    return { capabilities, db, graph, sha };
}

describe("a graph whose value is dropped to the cache folder", () => {
    test("reads it back from the cache folder and keeps it", async () => {
        const { db, graph, sha } = await browserWithDroppedValue();
        try {
            expect(await graph.getValue("big", ["a"])).toEqual(bigValue("a"));
            expect(await db.browserStorage().readLocalBlob(sha)).toBeDefined();
            expect(await graph.pull("big", ["a"])).toEqual(bigValue("a"));
        } finally {
            await db.close();
        }
    });

    test("says it needs vau.place when the browser is offline, and asks nothing", async () => {
        const { capabilities, db, graph } = await browserWithDroppedValue();
        try {
            const post = jest.fn().mockRejectedValue(new GrantTransportError("offline"));
            capabilities.grantTransport = { post, reachable: () => false };
            expect(isNeedsVauPlaceError(await graph.getValue("big", ["a"]).catch((e) => e))).toBe(true);
            expect(post).not.toHaveBeenCalled();
        } finally {
            await db.close();
        }
    });

    test("says it needs vau.place when vau.place does not answer", async () => {
        const { capabilities, db, graph, sha } = await browserWithDroppedValue();
        try {
            capabilities.grantTransport = { post: jest.fn().mockRejectedValue(new GrantTransportError("connection reset")) };
            expect(isNeedsVauPlaceError(await graph.pull("big", ["a"]).catch((e) => e))).toBe(true);
            expect(await db.browserStorage().readLocalBlob(sha)).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});
