/**
 * A dropped Journal range whose cache object is missing or damaged comes back from this
 * device's published segments, checked against the stub's hash
 * (`docs/specs/skrynia-local-storage-limit.md`, "When things go wrong"); when the
 * published Journal does not hold it either, it counts as lost.
 *
 * Every host is a browser database on an in-memory grant service. Two values of
 * 600 KiB make the first publish seal a segment, so its rows count as synced.
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, journalCache, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const { journalSequenceToString } = require("../src/generators/incremental_graph/journal");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger, stubRandomSeed } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(900000);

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

/** @template T @param {*} host @param {(db: *) => Promise<T>} fn @returns {Promise<T>} */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** A browser host with old rows covered by a sealed segment, and every run dropped. */
async function droppedHost() {
    const world = await makeSkryniaWorld();
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubRandomSeed(capabilities, 1000);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const { device } = await joinHost(capabilities, world, "a");
    const host = { capabilities, device, world };
    await withDb(host, async (db) => {
        const graph = await createIncrementalGraph(capabilities, db, NODE_DEFS);
        for (let i = 0; i < 20; i += 1) await graph.pull("small", ["s" + String(i)]);
        await graph.pull("big", ["p"]);
        await graph.pull("big", ["q"]);
        for (let i = 20; i < 25; i += 1) await graph.pull("small", ["s" + String(i)]);
    });
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions());
    const before = await records(host);
    // Values go first: a value whose record is dropped already is never dropped.
    /** @type {Map<string, string>} */
    const values = new Map();
    await withDb(host, async (db) => {
        for (const sha256 of db.browserStorage().storedBlobs().keys()) values.set(sha256, await db.browserStorage().readLocalBlob(sha256));
    });
    for (const sha256 of values.keys()) {
        expect((await valueCache.dropBlob(capabilities, sha256, valueCache.keptLocalOf(NO_MERGE_RULES, []))).status).toBe("dropped");
    }
    expect(values.size).toBeGreaterThan(1);
    const runs = [];
    for (const run of await journalCache.journalDropCandidates(capabilities)) {
        if ((await journalCache.dropJournalRange(capabilities, run.author, run.from, run.to)).status === "dropped") runs.push(run);
    }
    expect(runs.length).toBeGreaterThan(1);
    return { host, before, runs, values };
}

/** Every Journal row of both replicas, dropped ones read back in a maintenance pass. @param {*} host */
async function records(host) {
    return await skryniaSync.withMaintenanceFetching(host.capabilities, async () => withDb(host, async (db) => {
        /** @type {Record<string, string>} */
        const out = {};
        for (const replica of ["x", "y"]) {
            const ranges = journalStore.rangesOfJournal(db.schemaStorageForReplica(replica).journal);
            const lengths = await journalStore.readRetainedLengths(ranges);
            if (lengths instanceof Error) throw lengths;
            for (const [author, length] of lengths) {
                const last = BigInt(journalSequenceToString(length));
                for await (const [key, text] of journalStore.resolvedRecordRows(ranges, author, BigInt(1), last, journalStore.currentJournalItemFetcher())) {
                    out[replica + " " + String(key)] = text;
                }
            }
        }
        return out;
    }));
}

/** The keys of every object under a prefix of the world's store. @param {*} host @param {string} part */
function keysUnder(host, part) {
    const prefix = host.world.install.root.text + part + host.device.name + "/";
    return host.world.store.keys().filter((key) => key.startsWith(prefix));
}

/** @param {*} host */
async function lost(host) {
    const { store } = await skryniaSync.openJoinedTransport(host.capabilities);
    try { return await valueCache.lostItems(store); } finally { await store.close(); }
}

describe("a dropped Journal range whose cache object is gone", () => {
    test("comes back from the published segments when its cache object is deleted", async () => {
        const { host, before, runs } = await droppedHost();
        const cached = keysUnder(host, "/c/");
        expect(cached.length).toBeGreaterThan(0);
        for (const key of cached) host.world.store.drop(key);
        expect(await records(host)).toEqual(before);
        expect(await lost(host)).toEqual([]);
        // Bringing a range back into the database rebuilds it the same way.
        expect(await journalCache.fetchJournalRange(host.capabilities, runs[0].author, runs[0].from, runs[0].to)).toBe("fetched");
        expect(await records(host)).toEqual(before);
    });

    test("comes back from the published segments when its cache object is damaged", async () => {
        const { host, before } = await droppedHost();
        for (const key of keysUnder(host, "/c/")) host.world.store.poke(key, "damaged");
        expect(await records(host)).toEqual(before);
        expect(await lost(host)).toEqual([]);
    });

    test("counts as lost when the published segments are gone too, and comes back once they are", async () => {
        const { host, before } = await droppedHost();
        for (const key of keysUnder(host, "/c/")) host.world.store.drop(key);
        const saved = host.world.store.snapshot();
        for (const key of keysUnder(host, "/d/").filter((name) => name.includes("/s/"))) host.world.store.drop(key);
        const error = await records(host).catch((e) => e);
        expect(valueCache.isCacheItemLostError(error)).toBe(true);
        expect(error.message).toBe(valueCache.LOST_ITEM_MESSAGE);
        expect(await lost(host)).toContain(error.sha256);
        host.world.store.restore(saved);
        expect(await records(host)).toEqual(before);
        expect(await lost(host)).toEqual([]);
    });

    test("a dropped value whose record is dropped too comes back from the published segments", async () => {
        const { host, values } = await droppedHost();
        for (const key of keysUnder(host, "/c/")) host.world.store.drop(key);
        for (const [sha256, text] of values) {
            expect(await valueCache.fetchBlob(host.capabilities, sha256)).toBe("rebuilt");
            expect(await withDb(host, async (db) => db.browserStorage().readLocalBlob(sha256))).toBe(text);
        }
        expect(await lost(host)).toEqual([]);
    });

    test("a dropped value whose record cannot be read anywhere counts as lost", async () => {
        const { host, values } = await droppedHost();
        for (const key of keysUnder(host, "/c/")) host.world.store.drop(key);
        for (const key of keysUnder(host, "/d/").filter((name) => name.includes("/s/"))) host.world.store.drop(key);
        const [sha256] = [...values.keys()];
        const error = await valueCache.fetchBlob(host.capabilities, sha256).catch((e) => e);
        expect(valueCache.isCacheItemLostError(error)).toBe(true);
        expect(error.sha256).toBe(sha256);
        expect(await lost(host)).toContain(sha256);
    });

    test("a failure to reach vau.place is not taken for a lost item", async () => {
        const { host } = await droppedHost();
        for (const key of keysUnder(host, "/c/")) host.world.store.drop(key);
        const transport = host.capabilities.grantTransport;
        let calls = 0;
        host.capabilities.grantTransport = {
            ...transport,
            post: async (/** @type {string} */ endpoint, /** @type {Uint8Array} */ body) => {
                calls += 1;
                // The cache folder answers; the published Journal does not.
                if (calls > 1) throw new Error("offline");
                return await transport.post(endpoint, body);
            },
        };
        const error = await records(host).catch((e) => e);
        host.capabilities.grantTransport = transport;
        expect(valueCache.isCacheItemLostError(error)).toBe(false);
        expect(await lost(host)).toEqual([]);
    });
});
