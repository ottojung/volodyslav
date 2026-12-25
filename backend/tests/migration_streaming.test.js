/**
 * A Journal-aware migration of a history larger than one write batch.
 *
 * `$id-9304516876420351` accepts that a migration reads and rewrites the whole retained
 * Journal, and asks that it not hold the whole Journal in RAM. These tests run a real
 * cutover of a long history over a small graph and pin:
 *
 * - how many decoded value occurrences and how many queued writes exist at once;
 * - that the target's Journal is exactly the source's history under the codec, whatever
 *   the inactive replica held before, followed by what the migration authored; and
 * - that a damaged history is refused, with the active replica still selected.
 */
const v8 = require("v8");
const vm = require("vm");

/** Weak references to every value occurrence decoded so far. */
const mockDecoded = [];
let mockAfterDecode = () => {};

jest.mock("../src/generators/incremental_graph/journal", () => {
    const actual = jest.requireActual("../src/generators/incremental_graph/journal");
    return {
        ...actual,
        tryDecodeJournalRecord: (/** @type {string} */ text) => {
            const record = actual.tryDecodeJournalRecord(text);
            if (actual.isValueEvent(record)) {
                mockDecoded.push(new WeakRef(record));
                mockAfterDecode();
            }
            return record;
        },
    };
});
jest.mock("../src/generators/incremental_graph/database/constants", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database/constants"),
    RAW_BATCH_CHUNK_SIZE: 100,
}));
jest.mock("../src/generators/incremental_graph/database", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database"),
    checkpointMigration: async (_capabilities, _database, _before, _after, callback) => await callback(),
}));

const { RAW_BATCH_CHUNK_SIZE } = require("../src/generators/incremental_graph/database");
const { makeJournalFormatCodec } = require("../src/generators/incremental_graph/migration_codec");
const { rebuildProjectionNoLock } = require("../src/generators/incremental_graph/journal_rebuild");
const { defaultMergeOf } = require("./merge_rules_helpers");
const {
    contentsOf, differences, keepEverything, makeHost, migrate, publishHistory, recordsOf, withDatabase,
} = require("./long_history_helpers");

jest.setTimeout(120000);

v8.setFlagsFromString("--expose-gc");
const collectGarbage = vm.runInNewContext("gc");

describe("a migration of a history larger than one batch", () => {
    test("holds a bounded part of the history, and so does a projection rebuild", async () => {
        const host = makeHost();
        await publishHistory(host, 10 * RAW_BATCH_CHUNK_SIZE);
        const history = recordsOf((await contentsOf(host)).active).filter((text) => text.includes("entry_description")).length;
        expect(history).toBeGreaterThan(300);

        let mostHeld = 0;
        let sinceCollection = 0;
        mockAfterDecode = () => {
            sinceCollection += 1;
            // At least one collection falls into the second half of every pass over the history.
            if (sinceCollection < 150) return;
            sinceCollection = 0;
            collectGarbage();
            const held = mockDecoded.filter((reference) => reference.deref() !== undefined);
            mostHeld = Math.max(mostHeld, held.length);
            mockDecoded.splice(0, mockDecoded.length, ...held);
        };
        /** @param {() => Promise<unknown>} action */
        const observe = async (action) => {
            mockDecoded.length = 0;
            mostHeld = 0;
            Object.assign(host.control, { counting: true, count: 0, largestBatch: 0, recordsRead: 0, recordsReadBeforeWriting: -1 });
            await action();
            host.control.counting = false;
            expect(mostHeld).toBeGreaterThan(0);
            // What LevelDB hands over in one read may still be reachable at a collection.
            expect(mostHeld).toBeLessThan(100);
            expect(host.control.largestBatch).toBeLessThanOrEqual(RAW_BATCH_CHUNK_SIZE);
        };
        try {
            await observe(() => migrate(host));
            // The copy writes what it has read before it reads on.
            expect(host.control.recordsReadBeforeWriting).toBeGreaterThan(0);
            expect(host.control.recordsReadBeforeWriting).toBeLessThanOrEqual(RAW_BATCH_CHUNK_SIZE);
            await observe(() => withDatabase(host, (db) => rebuildProjectionNoLock(db, defaultMergeOf)));
        } finally {
            mockAfterDecode = () => {};
        }
    });

    test("makes the target's history the source's under the codec, and nothing the target held before", async () => {
        const host = makeHost();
        await publishHistory(host, 2 * RAW_BATCH_CHUNK_SIZE + 10);
        const source = await contentsOf(host);
        // The inactive replica holds a longer stream of the same writer and an occurrence.
        await withDatabase(host, async (db) => {
            const inactive = db.schemaStorageForReplica(db.otherReplicaName()).journal;
            const [first] = [...source.active].filter(([key]) => key.startsWith("!journal!record|"));
            const key = first[0].slice("!journal!".length);
            await inactive.put(key.slice(0, -4) + "9999", first[1]);
            await inactive.put("occurrence|" + "0".repeat(64), JSON.stringify({ node: "{}", valueId: "x" }));
        });
        const codec = makeJournalFormatCodec({
            rewriteNodeKey: (/** @type {any} */ key) => ({ head: key.head + "renamed", args: key.args }),
        });
        await migrate(host, keepEverything, codec, "renamed");

        const target = await contentsOf(host);
        expect(target.name).not.toBe(source.name);
        const before = recordsOf(source.active);
        const after = recordsOf(target.active);
        const renamed = before.map((text) => text.replace(/(head\\":\\")(leaf|wrap|pair)\\"/g, '$1$2renamed\\"'));
        expect(renamed[0]).not.toBe(before[0]);
        expect(renamed.findIndex((text, index) => text !== after[index])).toBe(-1);
        expect(after.length).toBeLessThan(before.length + 10);
        expect([...target.active.keys()].filter((key) => key.startsWith("!journal!occurrence|"))).toHaveLength(3);
        expect(differences(target.inactive, source.active)).toEqual([]);
    });

    /** @param {string[]} keys */
    const middleOf = (keys) => keys[Math.floor(keys.length / 2)];
    test.each([
        ["a hole", async (journal, keys) => { await journal.del(middleOf(keys)); }, /may not expose a hole/],
        ["a record which is not JSON", async (journal, keys) => { await journal.put(middleOf(keys), "{"); }, /no deterministic target representation/],
        ["a record stored under another coordinate", async (journal, keys) => { await journal.put(middleOf(keys), await journal.get(keys[3])); }, /disagrees with the record it stores/],
        ["a record under a key no record has", async (journal, keys) => {
            const last = keys[keys.length - 1];
            await journal.put(last.slice(0, last.lastIndexOf("|")) + "|{|" + last.slice(last.lastIndexOf("|") + 1), await journal.get(last));
        }, /disagrees with the record it stores/],
        ["a lost end of the local stream", async (journal, keys) => { await journal.del(keys[keys.length - 1]); }, /writer/],
        ["a record past the committed head", async (journal, keys) => {
            const last = keys[keys.length - 1];
            const text = JSON.parse(await journal.get(last));
            const next = keys.length + 1;
            await journal.put(last.slice(0, -String(next).length) + String(next), JSON.stringify(text).replace(":" + keys.length + '"', ":" + next + '"'));
        }, /is behind retained writer/],
        ["a reference to a record which is no occurrence", async (journal, keys) => {
            for (const key of keys.slice(20)) {
                const text = String(await journal.get(key));
                const value = /"value":"([a-z]+):\d+"/.exec(text);
                if (value !== null) {
                    await journal.put(key, text.replace(value[0], '"value":"' + value[1] + ':3"'));
                    return;
                }
            }
            throw new Error("the fixture holds no reference");
        }, /referenced ValueId/],
    ])("refuses %s and keeps the active replica selected", async (_label, damage, message) => {
        const host = makeHost();
        await publishHistory(host, 3 * RAW_BATCH_CHUNK_SIZE);
        await withDatabase(host, async (db) => {
            const journal = db.getSchemaStorage().journal;
            const keys = [];
            for await (const key of journal.keys({ gte: "record|", lt: "record}" })) keys.push(String(key));
            await damage(journal, keys);
        });
        const before = await contentsOf(host);
        await expect(migrate(host)).rejects.toThrow(message);
        const after = await contentsOf(host);
        expect(after.name).toBe(before.name);
        expect(differences(after.active, before.active)).toEqual([]);
    });
});
