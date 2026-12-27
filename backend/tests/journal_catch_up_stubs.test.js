/**
 * The replica catch-up carries the range stubs of the dropped rows it copies
 * (`journal_publish/catch_up_stubs.js`).
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { withCopiedHeadHeaders, withCoveringRangeStubs } = require("../src/generators/incremental_graph/journal_publish/catch_up_stubs");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(60000);

const AUTHOR = "writer";
const SHA = "a".repeat(64);

/** @param {bigint} sequence */
function recordInner(sequence) {
    return "!journal!" + journalStore.recordKeyText(AUTHOR, sequence);
}

/** @param {bigint} from @param {bigint} to */
function rangeInner(from, to) {
    return "!journal!" + journalStore.rangeStubKey(AUTHOR, from, to);
}

const RANGE_TEXT = journalStore.journalStubText(journalStore.rangeStubOf(SHA, 10));
const HEADER_TEXT = JSON.stringify({ stub: 1, sha256: "b".repeat(64), header: "h" });

/** A browser database: only a browser drops rows, so only its Journal holds range stubs. */
async function makeDatabase() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    return await getRootDatabase(capabilities);
}

/**
 * The active replica x holds records 1..3 of one writer only inside the range 1..3: 1 is
 * absent, 2 a header stub, 3 absent; and record 4 as a full row.
 * @param {*} db
 */
async function activeWithRange(db) {
    await db._rawPut("!x!" + rangeInner(BigInt(1), BigInt(3)), RANGE_TEXT);
    await db._rawPut("!x!" + recordInner(BigInt(2)), HEADER_TEXT);
    await db._rawPut("!x!" + recordInner(BigInt(4)), "{\"record\":4}");
}

describe("the catch-up's range stubs", () => {
    test("a copied dropped row brings its range stub, and a full row of the inactive replica stays", async () => {
        const db = await makeDatabase();
        try {
            await activeWithRange(db);
            await db._rawPut("!y!" + recordInner(BigInt(3)), "{\"record\":3}");
            const keys = [recordInner(BigInt(1)), recordInner(BigInt(2)), recordInner(BigInt(3)), recordInner(BigInt(4)), "!global!version"];
            const out = await withCoveringRangeStubs(db, "x", "y", keys);
            expect(out === undefined ? undefined : [...out].sort()).toEqual([
                "!global!version", recordInner(BigInt(1)), recordInner(BigInt(2)), recordInner(BigInt(4)), rangeInner(BigInt(1), BigInt(3)),
            ].sort());
            await db.copyReplicaKeys("x", "y", out ?? []);
            expect(await db._rawTextInSublevel("y", rangeInner(BigInt(1), BigInt(3)))).toBe(RANGE_TEXT);
            expect(await db._rawTextInSublevel("y", recordInner(BigInt(2)))).toBe(HEADER_TEXT);
            expect(await db._rawTextInSublevel("y", recordInner(BigInt(3)))).toBe("{\"record\":3}");
        } finally {
            await db.close();
        }
    });

    test("keys with no dropped row pass unchanged", async () => {
        const db = await makeDatabase();
        try {
            await db._rawPut("!x!" + recordInner(BigInt(4)), "{\"record\":4}");
            const keys = [recordInner(BigInt(4)), recordInner(BigInt(5)), "!journal!state"];
            expect(await withCoveringRangeStubs(db, "x", "y", keys)).toEqual(new Set(keys));
        } finally {
            await db.close();
        }
    });

    test("a range overlapping another range of the inactive replica, or a header stub no range covers, cannot be carried", async () => {
        const db = await makeDatabase();
        try {
            await activeWithRange(db);
            await db._rawPut("!y!" + rangeInner(BigInt(2), BigInt(2)), RANGE_TEXT);
            expect(await withCoveringRangeStubs(db, "x", "y", [recordInner(BigInt(1))])).toBeUndefined();
            await db._rawPut("!x!" + recordInner(BigInt(7)), HEADER_TEXT);
            expect(await withCoveringRangeStubs(db, "x", "y", [recordInner(BigInt(7))])).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});

describe("the catch-up's head header stubs", () => {
    const WRITER = "writerwriter";
    /** @param {bigint} sequence */
    const headInner = (sequence) => "!journal!" + journalStore.recordKeyText(WRITER, sequence);
    /** @param {string} node */
    const shardInner = (node) => "!journal!" + journalStore.retainedShardKeyText(node);
    /** @param {string} node @param {bigint} sequence */
    const shardText = (node, sequence) => JSON.stringify({ node, headId: WRITER + ":" + String(sequence), headHash: SHA });
    const RANGE = "!journal!" + journalStore.rangeStubKey(WRITER, BigInt(1), BigInt(3));

    test("a copied shard whose head the active replica holds only as a header stub brings it, with its range", async () => {
        const db = await makeDatabase();
        try {
            await db._rawPut("!x!" + RANGE, RANGE_TEXT);
            await db._rawPut("!x!" + headInner(BigInt(2)), HEADER_TEXT);
            await db._rawPut("!x!" + shardInner("node-a"), shardText("node-a", BigInt(2)));
            // A shard whose head is a full row needs nothing more.
            await db._rawPut("!x!" + headInner(BigInt(5)), "{\"record\":5}");
            await db._rawPut("!x!" + shardInner("node-b"), shardText("node-b", BigInt(5)));
            const keys = [shardInner("node-a"), shardInner("node-b")];
            const withHeads = await withCopiedHeadHeaders(db, "x", "y", keys);
            expect([...withHeads].sort()).toEqual([...keys, headInner(BigInt(2))].sort());
            const out = await withCoveringRangeStubs(db, "x", "y", withHeads);
            expect(out === undefined ? undefined : [...out].sort()).toEqual([...keys, headInner(BigInt(2)), RANGE].sort());
            await db.copyReplicaKeys("x", "y", out ?? []);
            expect(await db._rawTextInSublevel("y", headInner(BigInt(2)))).toBe(HEADER_TEXT);
            expect(await db._rawTextInSublevel("y", RANGE)).toBe(RANGE_TEXT);
        } finally {
            await db.close();
        }
    });

    test("nothing is added where the inactive replica holds the head already", async () => {
        const db = await makeDatabase();
        try {
            await db._rawPut("!x!" + RANGE, RANGE_TEXT);
            await db._rawPut("!x!" + headInner(BigInt(2)), HEADER_TEXT);
            await db._rawPut("!x!" + shardInner("node-a"), shardText("node-a", BigInt(2)));
            await db._rawPut("!y!" + headInner(BigInt(2)), "{\"record\":2}");
            const keys = [shardInner("node-a"), "!global!version"];
            expect(await withCopiedHeadHeaders(db, "x", "y", keys)).toEqual(new Set(keys));
        } finally {
            await db.close();
        }
    });
});
