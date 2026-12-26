/**
 * Dropping changes nothing but where bytes are kept
 * (`docs/specs/skrynia-local-storage-limit.md`, "Why losing the cache folder loses
 * nothing"): the same scenario of entries, edits, photos and synchronizations between
 * two browser engines, run once with no limit and once with a limit so small that every
 * drop pass drops everything it may, ends with the same values, the same Journal
 * records, the same published objects and the same photo bytes.
 *
 * Randomness (device names, credentials, invitation keys) is drawn from one seeded
 * sequence that restarts with each run, so both runs publish under the same names.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { skryniaSync } = require("../src/generators/incremental_graph");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const { journalSequenceToString } = require("../src/generators/incremental_graph/journal");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { bytesOf, capture, dropPass, openBrowser, requestAsset, sync, switchTo, withDb, withGraph } = require("./storage_limit_helpers");

jest.setTimeout(1800000);

/** @param {*} engine */
function nodeDefs(engine) {
    return [
        {
            output: "note(x)", inputs: [],
            computor: async (_i, _o, b) => ({
                type: "entry_description", description: `${b[0]} v${engine.edits[b[0]] ?? 0} ` + "n".repeat(6000),
            }),
            isDeterministic: false, hasSideEffects: false,
        },
        {
            output: "wrap(x)", inputs: ["note(x)"],
            computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description).slice(0, 12) }),
            isDeterministic: true, hasSideEffects: false,
        },
        {
            // Two of these make the first publish seal a segment, so old Journal rows count as synced.
            output: "big(x)", inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(600 * 1024) }),
            isDeterministic: false, hasSideEffects: false,
        },
    ];
}

const A_NOTES = ["a0", "a1", "a2", "a3", "a4"];
const B_NOTES = ["b0", "b1", "b2"];
const PHOTO_1 = "2024-01/01/ea/one.jpg";
const PHOTO_2 = "2024-01/01/eb/two.jpg";
const PHOTO_3 = "2024-01/02/ec/three.jpg";

/** A seeded byte sequence for `crypto.getRandomValues`. @param {number} seed */
function seededRandom(seed) {
    let state = seed >>> 0;
    return (/** @type {Uint8Array} */ out) => {
        for (let i = 0; i < out.length; i += 1) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            out[i] = state >>> 24;
        }
        return out;
    };
}

/** @param {*} engine @param {Array<string>} names */
async function pullWraps(engine, names) {
    await withGraph(engine, nodeDefs(engine), async (graph) => { for (const name of names) await graph.pull("wrap", [name]); });
}

/** @param {*} engine @param {Array<string>} names */
async function edit(engine, names) {
    await withGraph(engine, nodeDefs(engine), async (graph) => {
        for (const name of names) {
            engine.edits[name] = (engine.edits[name] ?? 0) + 1;
            await graph.invalidate("note", [name]);
            await graph.pull("wrap", [name]);
        }
    });
}

/** Every value, read through the graph, which fetches dropped ones back. @param {*} engine */
async function values(engine) {
    /** @type {Record<string, unknown>} */
    const out = {};
    await withGraph(engine, nodeDefs(engine), async (graph) => {
        for (const name of [...A_NOTES, ...B_NOTES]) {
            out["wrap " + name] = await graph.pull("wrap", [name]);
            out["note " + name] = await graph.pull("note", [name]);
        }
    });
    return out;
}

/** Every Journal row of both replicas, dropped ones read back. @param {*} engine */
async function records(engine) {
    switchTo(engine);
    return await skryniaSync.withMaintenanceFetching(engine.capabilities, async () => withDb(engine, async (db) => {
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

/** The bytes the assets route serves for each photo. @param {*} engine @param {Array<string>} photos */
async function photoBytes(engine, photos) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const photo of photos) {
        const answer = await requestAsset(engine, photo);
        out[photo] = answer.status + " " + Buffer.from(answer.body).toString("hex");
    }
    return out;
}

/** Every object vau.place holds outside the cache folders. @param {*} world */
function published(world) {
    /** @type {Record<string, string>} */
    const out = {};
    for (const key of world.store.keys()) {
        if (!key.includes("/c/")) out[key] = Buffer.from(world.store.peek(key)).toString("hex");
    }
    return out;
}

/**
 * Run the scenario, with a drop pass after every synchronization when `limitBytes` is set.
 * @param {number | undefined} limitBytes
 */
async function scenario(limitBytes) {
    const random = seededRandom(7);
    const spy = jest.spyOn(globalThis.crypto, "getRandomValues").mockImplementation(random);
    try {
        const world = await makeSkryniaWorld();
        const a = await openBrowser(world, "a", 1000);
        const b = await openBrowser(world, "b", 5000);
        const passes = [];
        /** @param {*} engine */
        const syncAndDrop = async (engine) => {
            await sync(engine);
            if (limitBytes !== undefined) passes.push(await dropPass(engine, limitBytes));
        };
        const days = (/** @type {number} */ n) => {
            for (const engine of [a, b]) engine.capabilities.datetime.advanceByDuration(fromDays(n));
        };

        await pullWraps(a, A_NOTES);
        await withGraph(a, nodeDefs(a), async (graph) => { await graph.pull("big", ["p"]); await graph.pull("big", ["q"]); });
        await capture(a, PHOTO_1, bytesOf(40000, 1));
        await capture(a, PHOTO_2, bytesOf(30000, 2));
        await syncAndDrop(a);

        days(1);
        await pullWraps(b, B_NOTES);
        await capture(b, PHOTO_3, bytesOf(20000, 3));
        await syncAndDrop(b);
        await syncAndDrop(a);

        days(2);
        await edit(a, ["a1"]);
        await pullWraps(a, B_NOTES);
        await photoBytes(a, [PHOTO_1, PHOTO_3]);
        await syncAndDrop(a);
        await syncAndDrop(b);

        days(3);
        await edit(b, ["b0", "a2"]);
        await pullWraps(b, A_NOTES);
        await photoBytes(b, [PHOTO_1]);
        await syncAndDrop(b);
        await syncAndDrop(a);
        await syncAndDrop(b);

        const view = {
            a: { values: await values(a), records: await records(a), photos: await photoBytes(a, [PHOTO_1, PHOTO_2, PHOTO_3]) },
            b: { values: await values(b), records: await records(b), photos: await photoBytes(b, [PHOTO_1, PHOTO_3]) },
        };
        return { view, published: published(world), passes };
    } finally {
        spy.mockRestore();
    }
}

describe("a small storage limit", () => {
    test("leaves values, Journal records, published objects and photos exactly as with no limit", async () => {
        const unlimited = await scenario(undefined);
        const limited = await scenario(1);
        const dropped = (/** @type {'value' | 'journal' | 'media'} */ kind) =>
            limited.passes.reduce((sum, pass) => sum + (pass?.dropped[kind].count ?? 0), 0);
        // The passes dropped values, Journal runs and photos, several times over.
        expect(dropped("value")).toBeGreaterThan(A_NOTES.length);
        expect(dropped("journal")).toBeGreaterThan(0);
        expect(dropped("media")).toBeGreaterThan(2);
        expect(limited.passes.every((pass) => pass?.stopped === "nothing-left")).toBe(true);

        expect(Object.keys(limited.view.a.values)).toHaveLength(2 * (A_NOTES.length + B_NOTES.length));
        expect(limited.view.a.photos[PHOTO_3]?.startsWith("200 ")).toBe(true);
        expect(limited.view).toEqual(unlimited.view);
        expect(limited.published).toEqual(unlimited.published);
    });
});
