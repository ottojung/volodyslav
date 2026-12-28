/**
 * A record over 4 MiB is published as a manifest and chunks
 * (`docs/specs/skrynia-store-layout.md`). The first publish after a version update encodes
 * every segment again; a segment that encodes to the bytes it had, or a record the
 * confirmed state covers, has its big records' objects on vau.place already, so they are
 * not uploaded again (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild
 * and reset"). Before Dec 28 every device, Node included, uploaded them again after every
 * update. The published state and objects stay exactly what they were.
 */

const { getRootDatabase, isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, makeIdentityJournalFormatCodec, runMigration, skryniaSync } = require("../src/generators/incremental_graph");
const { makeJournalFormatCodec } = require("../src/generators/incremental_graph/migration_codec");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [
    {
        output: "huge(x)", inputs: [],
        computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(4300 * 1024) }),
        isDeterministic: false, hasSideEffects: false,
    },
];

/** A Node install on a world that counts uploads of objects already there. */
async function nodeHost() {
    const seen = { creates: 0, again: 0 };
    let worldRef;
    const world = await makeSkryniaWorld({
        faults: ({ op, key }) => {
            if (op === "create" && key !== undefined && key.includes("/s/") && worldRef !== undefined) {
                seen.creates += 1;
                if (worldRef.store.peek(key) !== undefined) seen.again += 1;
            }
            return undefined;
        },
    });
    worldRef = world;
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    await joinHost(capabilities, world, "node");
    return { world, capabilities, seen };
}

/** @template T @param {*} capabilities @param {(db: *) => Promise<T>} fn @returns {Promise<T>} */
async function withDb(capabilities, fn) {
    const db = await getRootDatabase(capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @param {*} capabilities */
async function sync(capabilities) {
    capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(capabilities, skryniaSyncOptions()).catch((error) => {
        if (!isSyncMergeAggregateError(error)) throw error;
    });
}

/** Every object a published state names, big records' manifests and chunks included, that is missing. @param {*} world */
function missingObjects(world) {
    const missing = [];
    const text = (key) => { const value = world.store.peek(key); return value === undefined ? undefined : skrynia.fromUtf8(value); };
    for (const key of world.store.keys()) {
        const match = /^(.*\/d\/[a-z]{16})\/state$/.exec(key);
        if (match === null) continue;
        const state = skrynia.parseDeviceState(world.store.peek(key));
        for (const coverage of Object.values(state.authors)) {
            for (const segment of [...coverage.sealed, ...coverage.tail]) {
                const body = text(match[1] + "/s/" + segment.sha);
                if (body === undefined) { missing.push(segment.sha); continue; }
                for (const big of body.matchAll(/"bigRecord":"([0-9a-f]{64})"/g)) {
                    const manifest = text(match[1] + "/s/" + big[1]);
                    if (manifest === undefined) { missing.push(big[1]); continue; }
                    for (const chunk of JSON.parse(manifest).chunks) if (world.store.peek(match[1] + "/s/" + chunk.sha256) === undefined) missing.push(chunk.sha256);
                }
            }
        }
    }
    return missing;
}

/** A huge value published at an older version, then the update to the running one. @param {*} codec */
async function updated(codec) {
    const host = await nodeHost();
    await withDb(host.capabilities, async (db) => (await createIncrementalGraph(host.capabilities, db, NODE_DEFS)).pull("huge", ["h"]));
    await withDb(host.capabilities, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
    await sync(host.capabilities);
    expect(host.seen.again).toBe(0);
    const before = { creates: host.seen.creates, again: host.seen.again };
    await withDb(host.capabilities, async (db) => {
        await runMigration(host.capabilities, db, NODE_DEFS, async (storage) => {
            for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
        }, codec);
    });
    await sync(host.capabilities);
    return { creates: host.seen.creates - before.creates, again: host.seen.again - before.again, missing: missingObjects(host.world) };
}

describe("the first publish after an update of a device with a big record", () => {
    test("uploads none of the record's objects again when its bytes are unchanged", async () => {
        const result = await updated(makeIdentityJournalFormatCodec());
        expect(result.again).toBe(0);
        expect(result.missing).toEqual([]);
    });

    test("uploads the objects of a record whose bytes the update changed", async () => {
        const codec = makeJournalFormatCodec({
            rewriteComputedValue: (_key, payload) => (payload !== null && typeof payload === "object" && typeof payload.description === "string"
                ? { ...payload, description: "m " + payload.description } : payload),
        });
        const result = await updated(codec);
        // A new manifest and new chunks, besides the segments and pages.
        expect(result.creates).toBeGreaterThanOrEqual(3);
        expect(result.again).toBe(0);
        expect(result.missing).toEqual([]);
    });
});
