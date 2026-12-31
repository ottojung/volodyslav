/**
 * Journal rows dropped while the two replicas hold different writers
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub", "What may be dropped").
 *
 * A synchronization that imports a peer's history for the first time stages it into
 * one replica and moves the pointer, so the other replica holds none of that writer's
 * rows until the next synchronization brings it up. A drop pass in between must leave
 * both replicas, and everything read from them later, exactly as a run without drops.
 */

const { getRootDatabase, GRAPH_SCHEME_KEY, parseGraphScheme } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, journalCache, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const { journalSequenceToString, makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger, stubRandomSeed } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(900000);

const OPTIONS = skryniaSyncOptions();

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

/** @param {*} world @param {string} label @param {number} seed */
async function makeHost(world, label, seed) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubRandomSeed(capabilities, seed);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const { device } = await joinHost(capabilities, world, label);
    return { label, capabilities, device };
}

/**
 * @template T
 * @param {*} host
 * @param {(db: *) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @param {*} host @param {string} family @param {Array<string>} names */
async function pull(host, family, names) {
    await withDb(host, async (db) => {
        const graph = await createIncrementalGraph(host.capabilities, db, NODE_DEFS);
        for (const name of names) await graph.pull(family, [name]);
    });
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

/** @param {number} from @param {number} to @param {string} prefix */
function names(from, to, prefix) {
    return Array.from({ length: to - from }, (_, i) => prefix + String(from + i));
}

/** Drop every run that may be dropped now; the number dropped. @param {*} host */
async function dropAll(host) {
    let dropped = 0;
    for (const run of await journalCache.journalDropCandidates(host.capabilities)) {
        const outcome = await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to);
        if (outcome.status === "dropped") dropped += 1;
    }
    return dropped;
}

/** The writers each replica holds rows of. @param {*} host */
async function writersByReplica(host) {
    return await withDb(host, async (db) => {
        /** @type {Record<string, Array<string>>} */
        const out = {};
        for (const replica of ["x", "y"]) {
            const lengths = await journalStore.readRetainedLengths(journalStore.rangesOfJournal(db.schemaStorageForReplica(replica).journal));
            out[replica] = lengths instanceof Error ? [] : [...lengths.keys()].sort();
        }
        return out;
    });
}

/**
 * Every Journal row of both replicas read from the first coordinate, dropped ones read
 * back, every other journal key but the stubs, and every value.
 * @param {*} host
 */
async function localView(host) {
    return await skryniaSync.withMaintenanceFetching(host.capabilities, async () => withDb(host, async (db) => {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const replica of ["x", "y"]) {
            const storage = db.schemaStorageForReplica(replica);
            const ranges = journalStore.rangesOfJournal(storage.journal);
            const lengths = await journalStore.readRetainedLengths(ranges);
            if (lengths instanceof Error) throw lengths;
            for (const [author, length] of lengths) {
                const last = BigInt(journalSequenceToString(length));
                let expected = BigInt(1);
                for await (const [key, text] of journalStore.resolvedRecordRows(ranges, author, BigInt(1), last, journalStore.currentJournalItemFetcher())) {
                    expect(journalStore.looksLikeStub(text)).toBe(false);
                    expect(journalStore.sequenceOfRecordKey(String(key))).toBe(expected);
                    expected += BigInt(1);
                    out[replica + " " + String(key)] = text;
                }
                expect(expected).toBe(last + BigInt(1));
            }
            for await (const [key, text] of storage.journal.entries()) {
                const name = String(key);
                if (!name.startsWith("record|") && !name.startsWith("dropped|")) out[replica + " " + name] = String(text);
            }
            const lookup = await db.loadIdentifierLookupForReplica(replica).catch(() => undefined);
            for (const [id, nodeKey] of lookup?.idToKey ?? []) out[replica + " value " + String(nodeKey)] = await storage.values.get(id);
        }
        return out;
    }));
}

/** The live replica's retained heads, read with no fetcher. @param {*} host */
async function coldRead(host) {
    return await withDb(host, async (db) => {
        const storage = db.getSchemaStorage();
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const state = await journalStore.readRetainedReplayState(storage.journal, {
            localWriter: makeJournalAuthor(db.getFingerprint()),
            currentInputKeysOfNode: (/** @type {string} */ key) => template(key) ?? [],
            mergeOf: NO_MERGE_RULES,
        });
        if (state === undefined || state instanceof Error) throw state ?? new Error("no retained state");
        return Object.fromEntries(state.heads);
    });
}

/**
 * Peer b's sealed history reaches a's active replica alone; a publishes it, drops what
 * it may, and synchronizes again after b wrote more. `dropping` says whether a drops.
 * @param {boolean} dropping
 */
async function scenario(dropping) {
    const world = await makeSkryniaWorld();
    const a = await makeHost(world, "a", 1000);
    const b = await makeHost(world, "b", 2000);
    const seen = { onlyOneReplica: false, dropped: 0 };
    await pull(a, "small", names(0, 5, "a"));
    await sync(a);
    await pull(b, "small", names(0, 20, "b"));
    await pull(b, "big", ["p", "q"]);
    await pull(b, "small", names(20, 25, "b"));
    await sync(b);
    await sync(a);
    // The second synchronization publishes b's history from a; b wrote nothing since.
    await sync(a);
    const writers = await writersByReplica(a);
    seen.onlyOneReplica = writers.x.length !== writers.y.length;
    if (dropping) seen.dropped += await dropAll(a);
    await pull(b, "small", names(25, 30, "b"));
    await sync(b);
    await sync(a);
    if (dropping) seen.dropped += await dropAll(a);
    const afterCatchUp = { view: await localView(a), cold: await coldRead(a) };
    await pull(a, "small", names(5, 10, "a"));
    await sync(a);
    if (dropping) await valueCache.cleanUpCacheFolder(a.capabilities);
    await sync(a);
    await sync(b);
    return { world, a, b, seen, afterCatchUp, view: await localView(a), cold: await coldRead(a), peerView: await localView(b) };
}

describe("dropping while the two replicas hold different writers", () => {
    test("a writer held by one replica alone is dropped from neither until both hold it, and every read matches a run without drops", async () => {
        const plain = await scenario(false);
        const dropped = await scenario(true);
        expect(dropped.seen.onlyOneReplica).toBe(true);
        expect(dropped.seen.dropped).toBeGreaterThan(0);
        expect(dropped.afterCatchUp).toEqual(plain.afterCatchUp);
        expect(dropped.view).toEqual(plain.view);
        expect(dropped.cold).toEqual(plain.cold);
        expect(dropped.peerView).toEqual(plain.peerView);
        // Every range stub of either replica names an object still in the cache folder.
        const kept = await withDb(dropped.a, async (db) => {
            const stubs = [];
            for (const replica of ["x", "y"]) {
                for await (const range of journalStore.storedRanges(journalStore.rangesOfJournal(db.schemaStorageForReplica(replica).journal))) {
                    stubs.push(range.stub.sha256);
                }
            }
            return stubs;
        });
        expect(kept.length).toBeGreaterThan(0);
        const { world, a } = dropped;
        for (const sha256 of kept) {
            expect(world.store.peek(skrynia.cacheObjectKey(world.install.root, a.device, sha256, undefined))).toBeDefined();
        }
    });
});
