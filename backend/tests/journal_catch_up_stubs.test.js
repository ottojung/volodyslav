/**
 * The replica catch-up carries the range stubs of the dropped rows it copies
 * (`journal_publish/catch_up_stubs.js`).
 */

const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { withCoveringRangeStubs } = require("../src/generators/incremental_graph/journal_publish/catch_up_stubs");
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

async function makeDatabase() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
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
