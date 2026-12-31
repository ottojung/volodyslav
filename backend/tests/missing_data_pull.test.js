/**
 * Pulls and reads on a browser database whose values are dropped
 * (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without holding the graph
 * lock"): a pull fetches what it meets outside every lock and starts again, offline it
 * fails at once with "needs vau.place" and writes nothing, a node with side effects runs
 * once across restarts, an old value used only for comparison is compared by hash, and
 * reads outside a pull recover once vau.place answers.
 *
 * The cache folder is a fake here: dropping a value keeps its bytes in the test's source,
 * and fetching writes them back as the blob row, under the exclusive lock, as the real
 * fetch does.
 */

const { getRootDatabase, serializeNodeKey, stringToNodeName } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, holidayActivity, isNeedsVauPlaceError, makeUnchanged } = require("../src/generators/incremental_graph");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

/** A computed value whose stored JSON is about 5 KiB per character of `mark`. */
function big(mark) {
    return { type: "entry_description", description: mark.repeat(5 * 1024) };
}

/** The mark a value was made from. */
function markOf(value) {
    return value.description.slice(0, value.description.length / (5 * 1024));
}

/**
 * The node definitions over the `state` they read: `source` (old value used in any way)
 * gives `a` (compared) and `b` (ignored), which give `top`, `k` and `effect`; `effect`
 * has side effects and reads `side` without taking it as an input.
 */
function definitions(state) {
    return [
        { output: "source", inputs: [], computor: async () => big("s" + state.head + state.tail), isDeterministic: false, hasSideEffects: false },
        { output: "side", inputs: [], computor: async () => big("w"), isDeterministic: false, hasSideEffects: false },
        {
            output: "a", inputs: ["source"], oldValueUse: "compared", isDeterministic: true, hasSideEffects: false,
            computor: async ([source], old) => {
                const value = big("a" + markOf(source).slice(1, 2));
                return old !== undefined && JSON.stringify(old) === JSON.stringify(value) ? makeUnchanged() : value;
            },
        },
        { output: "b", inputs: ["source"], oldValueUse: "ignored", isDeterministic: true, hasSideEffects: false, computor: async ([source]) => big("b" + markOf(source).slice(2)) },
        { output: "k", inputs: ["a"], oldValueUse: "ignored", isDeterministic: true, hasSideEffects: false, computor: async ([a]) => big("k" + markOf(a)) },
        { output: "top", inputs: ["a", "b"], oldValueUse: "ignored", isDeterministic: true, hasSideEffects: false, computor: async ([a, b]) => big("t" + markOf(a) + markOf(b)) },
        {
            output: "effect", inputs: ["k", "b"], hiddenReads: ["side"], oldValueUse: "ignored", isDeterministic: false, hasSideEffects: true,
            computor: async ([k, b]) => {
                const side = await state.graph.unsafeGetValue("side");
                state.effects += 1;
                return big("e" + markOf(k) + markOf(b) + markOf(side));
            },
        },
    ];
}

const NODES = ["source", "side", "a", "b", "k", "top", "effect"];

/** A source whose fetch puts back the bytes `dropAll` kept. */
function fakeCacheFolder(capabilities, db) {
    const folder = {
        online: true,
        kept: new Map(),
        fetched: [],
        reachable: () => folder.online,
        fetchValue: async (sha256) => {
            folder.fetched.push(sha256);
            await holidayActivity(capabilities.sleeper, async () => {
                await db.browserStorage().restoreLocalBlob(sha256, folder.kept.get(sha256));
            });
        },
        isUnreachable: () => false,
        pin: () => () => undefined,
    };
    return folder;
}

/** A browser database with the graph over `state`, computed once. */
async function computedBrowser(state) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const db = await getRootDatabase(capabilities);
    const folder = fakeCacheFolder(capabilities, db);
    const graph = await createIncrementalGraph(capabilities, db, definitions(state), folder);
    state.graph = graph;
    for (const node of ["side", "top", "effect"]) await graph.pull(node);
    return { capabilities, db, folder, graph };
}

/** Drop the bytes of every value: keep them in the fake folder and delete the blob rows. */
async function dropAll(db, folder) {
    const storage = db.browserStorage();
    for (const sha of (await storage.namedValueBlobs()).keys()) {
        const text = await storage.readLocalBlob(sha);
        if (text === undefined) continue;
        folder.kept.set(sha, text);
        await storage.deleteLocalBlob(sha);
    }
}

/** The hash of the blob a node's row names. */
async function blobOf(db, node) {
    const id = db.nodeKeyToId(serializeNodeKey({ head: stringToNodeName(node), args: [] }));
    const stub = await db.getSchemaStorage().values.droppedStub(id);
    if (stub === undefined) throw new Error(node + " is not dropped");
    return stub.sha256;
}

async function freshnessOf(graph) {
    const out = {};
    for (const node of NODES) out[node] = await graph.getFreshness(node);
    return out;
}

describe("a pull on a browser database whose values are dropped", () => {
    const opened = [];
    afterEach(async () => {
        for (const db of opened.splice(0)) await db.close();
    });

    async function setUp(state) {
        const browser = await computedBrowser(state);
        opened.push(browser.db);
        return browser;
    }

    test("it restarts until it has what it needs and gives the values of a database that dropped nothing", async () => {
        const dropped = { head: "1", tail: "x", effects: 0 };
        const kept = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(dropped);
        const reference = await setUp(kept);
        for (const [state, g] of [[dropped, graph], [kept, reference.graph]]) {
            state.tail = "y";
            await g.invalidate("source");
        }
        await dropAll(db, folder);
        const early = await Promise.all(["side", "source"].map((node) => blobOf(db, node)));
        const met = await Promise.all(["k", "a"].map((node) => blobOf(db, node)));

        const effect = await graph.pull("effect");
        const top = await graph.pull("top");

        expect(effect).toEqual(await reference.graph.pull("effect"));
        expect(top).toEqual(await reference.graph.pull("top"));
        for (const node of NODES) {
            expect(await graph.getValue(node)).toEqual(await reference.graph.getValue(node));
        }
        // `side` (a declared hidden read) and `source` (an old value used in any way) were
        // seen before the lock; `k` and then `a` were met under it, one restart each.
        expect(new Set(folder.fetched.slice(0, 2))).toEqual(new Set(early));
        expect(folder.fetched.slice(2, 4)).toEqual(met);
        expect(dropped.effects).toBe(kept.effects);
    });

    test("the node with side effects runs once across the restarts", async () => {
        const state = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(state);
        expect(state.effects).toBe(1);
        state.tail = "y";
        await graph.invalidate("source");
        await dropAll(db, folder);
        await graph.pull("effect");
        expect(folder.fetched.length).toBeGreaterThanOrEqual(4);
        expect(state.effects).toBe(2);
    });

    test("offline it fails at once with 'needs vau.place' and leaves the graph as it was", async () => {
        const state = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(state);
        state.tail = "y";
        await graph.invalidate("source");
        await dropAll(db, folder);
        const before = await freshnessOf(graph);
        folder.online = false;

        const error = await graph.pull("effect").catch((e) => e);

        expect(isNeedsVauPlaceError(error)).toBe(true);
        expect(error.message).toMatch(/needs vau\.place/);
        expect(folder.fetched).toEqual([]);
        expect(state.effects).toBe(1);
        expect(await freshnessOf(graph)).toEqual(before);
    });

    test("an old value used only for comparison is compared by its hash, not fetched", async () => {
        const state = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(state);
        state.tail = "y";
        await graph.invalidate("source");
        await dropAll(db, folder);
        const aBlob = await blobOf(db, "a");
        const before = await graph.getModificationTime("a");

        const a = await graph.pull("a");

        expect(a).toEqual(big("a1"));
        expect(folder.fetched).not.toContain(aBlob);
        expect(await graph.getFreshness("a")).toBe("up-to-date");
        expect((await graph.getModificationTime("a")).toMillis()).toBe(before.toMillis());
    });

    test("an ignored old value is neither fetched nor given to the computor", async () => {
        const state = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(state);
        state.head = "2";
        await graph.invalidate("source");
        await dropAll(db, folder);
        const bBlob = await blobOf(db, "b");
        expect(await graph.pull("b")).toEqual(big("bx"));
        expect(folder.fetched).not.toContain(bBlob);
    });

    test("reads outside a pull fetch and ask again, and offline say they need vau.place", async () => {
        const state = { head: "1", tail: "x", effects: 0 };
        const { db, folder, graph } = await setUp(state);
        await dropAll(db, folder);
        folder.online = false;
        expect(isNeedsVauPlaceError(await graph.getValue("top").catch((e) => e))).toBe(true);
        const read = () => graph.withMissingData(() => graph.unsafeGetValue("side"));
        expect(isNeedsVauPlaceError(await read().catch((e) => e))).toBe(true);

        folder.online = true;
        expect(await graph.getValue("top")).toEqual(big("ta1bx"));
        expect(await read()).toEqual(big("w"));
    });
});
