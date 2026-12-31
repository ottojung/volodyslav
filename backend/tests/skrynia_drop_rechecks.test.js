/**
 * A drop checks what was published again after its upload, under the exclusive lock
 * (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first, then drop"): a
 * synchronization may move this device's published state while the upload runs.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, journalCache, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger, stubRandomSeed } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(600000);

const KEPT_LOCAL = valueCache.keptLocalOf(NO_MERGE_RULES, []);

const NODE_DEFS = [
    {
        output: "small(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: "small " + b[0] }),
        isDeterministic: false, hasSideEffects: false,
    },
    {
        output: "big(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(600 * 1024) }),
        isDeterministic: false, hasSideEffects: false,
    },
];

/** A browser host whose first publish sealed a segment. */
async function sealedHost() {
    const world = await makeSkryniaWorld();
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubRandomSeed(capabilities, 1300);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    await joinHost(capabilities, world, "a");
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, NODE_DEFS);
        for (let i = 0; i < 20; i += 1) await graph.pull("small", ["s" + String(i)]);
        await graph.pull("big", ["p"]);
        await graph.pull("big", ["q"]);
        for (let i = 20; i < 25; i += 1) await graph.pull("small", ["s" + String(i)]);
    } finally {
        await db.close();
    }
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions());
    return capabilities;
}

/**
 * A transport whose store answers the published state truly the first time and as
 * absent the second, as after a reset that moved it during the upload.
 * @param {*} capabilities
 */
async function movingTransport(capabilities) {
    const transport = await skryniaSync.openJoinedTransport(capabilities);
    const read = transport.store.readPublished.bind(transport.store);
    const spy = jest.spyOn(transport.store, "readPublished").mockImplementationOnce(read).mockResolvedValueOnce(undefined);
    return { transport, spy };
}

describe("a drop after its upload", () => {
    test("of a Journal run reads the published state again, and refuses when it moved", async () => {
        const capabilities = await sealedHost();
        const [run] = await journalCache.journalDropCandidates(capabilities);
        expect(run).toBeDefined();
        const { transport, spy } = await movingTransport(capabilities);
        try {
            const moved = await journalCache.dropJournalRange(capabilities, run.author, run.from, run.to, undefined, transport);
            expect(moved).toEqual({ status: "refused", reason: "this device has published nothing yet" });
            expect(spy).toHaveBeenCalledTimes(2);
            spy.mockRestore();
            const dropped = await journalCache.dropJournalRange(capabilities, run.author, run.from, run.to, undefined, transport);
            expect(dropped.status).toBe("dropped");
        } finally {
            await transport.store.close();
        }
    });

    test("of a value reads the published state again, and refuses when it moved", async () => {
        const capabilities = await sealedHost();
        const blobs = await (async () => {
            const db = await getRootDatabase(capabilities);
            try { return [...db.browserStorage().storedBlobs().keys()]; } finally { await db.close(); }
        })();
        expect(blobs.length).toBeGreaterThan(0);
        const { transport, spy } = await movingTransport(capabilities);
        try {
            const shared = { transport, index: valueCache.makeBlobIndex() };
            const moved = await valueCache.dropBlob(capabilities, blobs[0], KEPT_LOCAL, undefined, shared);
            expect(moved.status).toBe("refused");
            expect(moved.reason).toContain("it changed while it was uploaded");
            expect(spy).toHaveBeenCalledTimes(2);
            spy.mockRestore();
            expect((await valueCache.dropBlob(capabilities, blobs[0], KEPT_LOCAL, undefined, shared)).status).toBe("dropped");
        } finally {
            await transport.store.close();
        }
    });
});
