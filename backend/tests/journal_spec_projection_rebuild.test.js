/**
 * Journal spec check. `database-lifecycle.md` §11 and
 * `incremental-graph-journal-locking.md` §Projection rebuild: when a replica's Journal
 * is intact, maintenance may rebuild its graph and derived indexes from that Journal
 * alone, without changing any Journal record. Missing or malformed authoritative
 * history is not repaired: the rebuild fails and the active replica stays as it was.
 */
const fs = require("fs");
const path = require("path");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { isProjectionRebuildError } = require("../src/generators/incremental_graph/journal_rebuild");
const { rebuildDatabase } = require("../src/rebuild_database");
const { makeSpecGraph, checkGraphEqualsReplay, replayDisagreement, specCapabilities, value } = require("./journal_spec_graph_helpers");
const { rebuildProjection } = require("./merge_rules_helpers");

jest.setTimeout(60000);

/** A is a leaf, B reads A, C reads B and A. */
function nodes(world) {
    return [
        { output: "A(x)", inputs: [], computor: async (_i, _o, b) => value(world[b[0]] ?? 0), isDeterministic: false, hasSideEffects: false },
        { output: "B(x)", inputs: ["A(x)"], computor: async (i) => value(i[0].value + 1), isDeterministic: true, hasSideEffects: false },
        { output: "C(x)", inputs: ["B(x)", "A(x)"], computor: async (i) => value(i[0].value * 10 + i[1].value), isDeterministic: true, hasSideEffects: false },
    ];
}

async function keyValues(sublevel) {
    const out = new Map();
    for await (const k of sublevel.keys()) out.set(String(k), JSON.stringify(await sublevel.get(k)));
    return out;
}

async function journalRecords(db) {
    const all = await keyValues(db.getSchemaStorage().journal);
    return new Map([...all].filter(([k]) => k.startsWith("record|")));
}

async function recordKeysOf(db) {
    const keys = [];
    for await (const k of db.getSchemaStorage().journal.keys()) {
        if (String(k).startsWith("record|")) keys.push(k);
    }
    return keys;
}

async function graphState(db) {
    const s = db.getSchemaStorage();
    return {
        values: await keyValues(s.values),
        freshness: await keyValues(s.freshness),
        valid: await keyValues(s.valid),
        timestamps: await keyValues(s.timestamps),
        identifiers: JSON.stringify(await s.global.get("identifiers_keys_map")),
        lastNodeIndex: await s.global.get("last_node_index"),
    };
}

/** Build a graph with fresh, stale and edge-carrying nodes and return its state. */
async function seed() {
    const world = { a: 1, b: 2 };
    const { capabilities, db, graph } = await makeSpecGraph(nodes(world));
    await graph.pull("C", ["a"]);
    await graph.pull("C", ["b"]);
    world.a = 5;
    await graph.invalidate("A", ["a"]);
    await checkGraphEqualsReplay(db, graph);
    const before = await graphState(db);
    const records = await journalRecords(db);
    await db.close();
    return { capabilities, world, before, records };
}

/** Damage every kind of derived state, leaving the Journal records alone. */
async function damage(capabilities) {
    const db = await getRootDatabase(capabilities);
    try {
        const s = db.getSchemaStorage();
        const first = async (sublevel, index = 0) => {
            const keys = [];
            for await (const k of sublevel.keys()) keys.push(k);
            return keys[index];
        };
        await s.values.put(await first(s.values), { type: "number", value: 999 });
        await s.freshness.del(await first(s.freshness));
        await s.valid.del(await first(s.valid));
        await s.timestamps.put(await first(s.timestamps, 1), { createdAt: "2000-01-01T00:00:00.000Z", modifiedAt: "2000-01-01T00:00:00.000Z" });
        for await (const key of s.journal.keys()) {
            const name = String(key);
            if (name.startsWith("occurrence|") || name.startsWith("retained_state")) {
                await s.journal.del(key);
            }
        }
    } finally {
        await db.close();
    }
}

describe("Journal spec: projection rebuild", () => {
    test("rebuilds damaged graph data and derived indexes from the Journal alone", async () => {
        const { capabilities, world, before, records } = await seed();
        await damage(capabilities);
        {
            // The damaged replica no longer opens as a graph, or no longer equals replay.
            const db = await getRootDatabase(capabilities);
            const problem = await createIncrementalGraph(capabilities, db, nodes(world))
                .then((graph) => replayDisagreement(db, graph), (error) => String(error));
            expect(problem).toBeDefined();
            await db.close();
        }

        const result = await rebuildProjection(capabilities);
        expect(result.nodes).toBe(6);

        const db = await getRootDatabase(capabilities);
        try {
            expect(await graphState(db)).toEqual(before);
            expect(await journalRecords(db)).toEqual(records);
            // The damaged replica the rebuild left must not pass as a faithful mirror,
            // or the next staged synchronization would publish it again.
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
            const graph = await createIncrementalGraph(capabilities, db, nodes(world));
            await checkGraphEqualsReplay(db, graph);
            // The rebuilt replica serves ordinary work: the stale branch recomputes and
            // a new node is authored after the rebuilt allocator watermark.
            expect((await graph.pull("C", ["a"])).value).toBe(65);
            expect((await graph.pull("C", ["c"])).value).toBe(10);
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });

    test("is idempotent on an undamaged database", async () => {
        const { capabilities, before, records } = await seed();
        await rebuildProjection(capabilities);
        await rebuildProjection(capabilities);
        const db = await getRootDatabase(capabilities);
        try {
            expect(await graphState(db)).toEqual(before);
            expect(await journalRecords(db)).toEqual(records);
        } finally {
            await db.close();
        }
    });

    test("refuses a Journal with a hole before it touches either replica", async () => {
        const { capabilities } = await seed();
        const contents = async (/** @type {any} */ db) => {
            const keys = [];
            for await (const key of db.db.keys()) keys.push(String(key));
            return keys;
        };
        let before;
        {
            const db = await getRootDatabase(capabilities);
            const recordKeys = await recordKeysOf(db);
            await db.getSchemaStorage().journal.del(recordKeys[Math.floor(recordKeys.length / 2)]);
            await db.schemaStorageForReplica(db.otherReplicaName()).global.put("version", "untouched");
            before = await contents(db);
            await db.close();
        }
        await expect(rebuildProjection(capabilities)).rejects.toThrow(/is not well formed/);
        const db = await getRootDatabase(capabilities);
        try {
            expect(await contents(db)).toEqual(before);
        } finally {
            await db.close();
        }
    });

    test("refuses a truncated Journal and leaves the active replica unchanged", async () => {
        const { capabilities, before } = await seed();
        let activeBefore;
        {
            const db = await getRootDatabase(capabilities);
            activeBefore = db.currentReplicaName();
            const recordKeys = await recordKeysOf(db);
            await db.getSchemaStorage().journal.del(recordKeys[recordKeys.length - 1]);
            await db.close();
        }
        const error = await rebuildProjection(capabilities).catch((e) => e);
        expect(error).toBeInstanceOf(Error);
        const db = await getRootDatabase(capabilities);
        try {
            expect(db.currentReplicaName()).toBe(activeBefore);
            expect(await graphState(db)).toEqual(before);
        } finally {
            await db.close();
        }
    });

    test("refuses to create a database where none exists", async () => {
        const capabilities = specCapabilities();
        const error = await rebuildProjection(capabilities).catch((e) => e);
        expect(isProjectionRebuildError(error)).toBe(true);
        const live = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        expect(fs.existsSync(live)).toBe(false);
    });

    test("the rebuild-database command rebuilds and reports what it rebuilt", async () => {
        const { capabilities, before } = await seed();
        await damage(capabilities);
        await rebuildDatabase(capabilities);
        expect(capabilities.logger.printf).toHaveBeenCalledWith(expect.stringMatching(/^Rebuilt 6 node\(s\) from \d+ Journal record\(s\)/));
        const db = await getRootDatabase(capabilities);
        try {
            expect(await graphState(db)).toEqual(before);
        } finally {
            await db.close();
        }
    });

    test("rebuilds a damaged identifier map and node counter, which stop the database opening", async () => {
        const { capabilities, before, records } = await seed();
        {
            const db = await getRootDatabase(capabilities);
            await db.getSchemaStorage().global.put("identifiers_keys_map", "not a map");
            await db.getSchemaStorage().global.del("last_node_index");
            await db.close();
        }
        expect(await getRootDatabase(capabilities).then((db) => db.close(), (e) => e)).toBeInstanceOf(Error);

        await rebuildProjection(capabilities);
        const db = await getRootDatabase(capabilities);
        try {
            expect(await graphState(db)).toEqual(before);
            expect(await journalRecords(db)).toEqual(records);
        } finally {
            await db.close();
        }
    });

    test("a crash after the pointer move still leaves no faithful mirror of the damaged replica", async () => {
        const { capabilities } = await seed();
        await damage(capabilities);
        const probe = await getRootDatabase(capabilities);
        const proto = Object.getPrototypeOf(probe);
        await probe.close();
        const clear = proto.clearReplicaStorage;
        let calls = 0;
        proto.clearReplicaStorage = async function (name) {
            calls += 1;
            // The rebuild clears the inactive replica first, then the abandoned one:
            // the second clear is the crash point.
            if (calls === 2) throw new Error("crash after the pointer move");
            return await clear.call(this, name);
        };
        try {
            await expect(rebuildProjection(capabilities)).rejects.toThrow("crash after the pointer move");
        } finally {
            proto.clearReplicaStorage = clear;
        }
        const db = await getRootDatabase(capabilities);
        try {
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
            const graph = await createIncrementalGraph(capabilities, db, nodes({ a: 5, b: 2 }));
            await checkGraphEqualsReplay(db, graph);
        } finally {
            await db.close();
        }
    });
});
