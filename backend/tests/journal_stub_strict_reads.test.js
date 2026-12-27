/**
 * Readers of local Journal rows never take a stub's text for a record, and rows are
 * packed for dropping only when they unpack to exactly the same rows
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub", "Readers of local Journal rows").
 */

const crypto = require("crypto");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const { journalKeyToString, stringToJournalKey } = require("../src/generators/incremental_graph/database");
const { isLocalCutError, localRecordText } = require("../src/generators/incremental_graph/skrynia_sync/local_cut");

const AUTHOR = "author";
const RECORD = "{\"id\":\"r\",\"payload\":1}";

/** @param {number} n */
function key(n) {
    return journalStore.recordKeyText(AUTHOR, BigInt(n));
}

/** A replica's journal held in memory, with the range reads the readers use. @param {Array<[string, string]>} rows */
function memoryJournal(rows) {
    const sorted = [...rows].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return {
        entries(options = {}) {
            const gte = options.gte === undefined ? undefined : journalKeyToString(options.gte);
            const lte = options.lte === undefined ? undefined : journalKeyToString(options.lte);
            let list = sorted.filter(([k]) => (gte === undefined || k >= gte) && (lte === undefined || k <= lte));
            if (options.reverse === true) list = [...list].reverse();
            if (options.limit !== undefined) list = list.slice(0, options.limit);
            return (async function* () {
                for (const [k, t] of list) yield [stringToJournalKey(k), t];
            })();
        },
    };
}

/** @param {Array<[string, string]>} rows */
function databaseOf(rows) {
    const journal = memoryJournal(rows);
    return { currentReplicaName: () => "x", schemaStorageForReplica: () => ({ journal }) };
}

const HEADER_STUB = journalStore.journalStubText(journalStore.headerStubOf("ab".repeat(32), "{\"id\":\"r\"}"));
const GARBLED_STUB = "{\"stub\":1,\"oops\"";

describe("strict reads of local Journal rows", () => {
    test("a header stub that no range covers is an error, never a record", async () => {
        const ranges = journalStore.rangesOfJournal(memoryJournal([[key(1), RECORD], [key(2), HEADER_STUB]]));
        const read = [];
        const error = await (async () => {
            for await (const [, text] of journalStore.resolvedRecordRows(ranges, AUTHOR, BigInt(1), BigInt(2), undefined)) read.push(text);
        })().catch((e) => e);
        expect(read).toEqual([RECORD]);
        expect(journalStore.isDroppedRangeError(error)).toBe(true);
    });

    test("a writer whose first rows are dropped, with no row left at 1, is read from its first range", async () => {
        // The test round of Dec 27: a reset read the whole prefix from 0, met no range at
        // 0, skipped to the first stored row and refused the Journal as having a hole at 1.
        const record = (/** @type {number} */ n) => "{\"id\":\"r" + n + "\"}";
        const ranged = (/** @type {number} */ from, /** @type {number} */ to) => {
            const rows = [];
            for (let n = from; n <= to; n += 1) rows.push({ key: key(n), text: record(n) });
            const packed = journalStore.packJournalRows(rows);
            const sha256 = crypto.createHash("sha256").update(packed, "utf8").digest("hex");
            return { packed, sha256, row: [journalStore.rangeStubKey(AUTHOR, BigInt(from), BigInt(to)),
                journalStore.journalStubText(journalStore.rangeStubOf(sha256, Buffer.byteLength(packed)))] };
        };
        const first = ranged(1, 3);
        const head = ranged(4, 4);
        const packs = new Map([[first.sha256, first.packed], [head.sha256, head.packed]]);
        const headStub = journalStore.journalStubText(journalStore.headerStubOf(head.sha256, "{\"id\":\"r4\"}"));
        const ranges = journalStore.rangesOfJournal(memoryJournal([
            first.row, head.row, [key(4), headStub], [key(5), record(5)],
        ]));
        const fetcher = async (/** @type {string} */ sha256) => packs.get(sha256) ?? "";
        for (const start of [0, 1, 2]) {
            const read = [];
            for await (const [rowKey, text] of journalStore.resolvedRecordRows(ranges, AUTHOR, BigInt(start), BigInt(5), fetcher)) {
                read.push([journalKeyToString(rowKey), text]);
            }
            const expected = [1, 2, 3, 4, 5].filter((n) => n >= start).map((n) => [key(n), record(n)]);
            expect(read).toEqual(expected);
        }
    });

    test("an absent row no range covers is skipped, and the rows after it are still read", async () => {
        const ranges = journalStore.rangesOfJournal(memoryJournal([[key(2), RECORD], [key(3), RECORD]]));
        const read = [];
        for await (const [rowKey] of journalStore.resolvedRecordRows(ranges, AUTHOR, BigInt(0), BigInt(3), undefined)) {
            read.push(journalKeyToString(rowKey));
        }
        expect(read).toEqual([key(2), key(3)]);
    });

    test("a damaged stub is a cut error, not a rolled-back record", async () => {
        const db = databaseOf([[key(1), RECORD], [key(2), GARBLED_STUB]]);
        expect(await localRecordText(db, AUTHOR, BigInt(1))).toBe(RECORD);
        expect(await localRecordText(db, AUTHOR, BigInt(3))).toBeUndefined();
        const error = await localRecordText(db, AUTHOR, BigInt(2)).catch((e) => e);
        expect(isLocalCutError(error)).toBe(true);
    });

    test("rows are packed only when they unpack to the same rows", () => {
        const rows = [{ key: key(1), text: RECORD }, { key: key(2), text: "with\ta tab" }];
        expect(journalStore.packJournalRowsChecked(rows)).toBe(journalStore.packJournalRows(rows));
        expect(journalStore.packJournalRowsChecked([{ key: key(1), text: "a\nnewline" }])).toBeUndefined();
        expect(journalStore.packJournalRowsChecked([{ key: "a\tkey", text: RECORD }])).toBeUndefined();
        expect(journalStore.packJournalRowsChecked([{ key: "", text: RECORD }])).toBeUndefined();
        expect(journalStore.packJournalRowsChecked([])).toBeUndefined();
    });
});
