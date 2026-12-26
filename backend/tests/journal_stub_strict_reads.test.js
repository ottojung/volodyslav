/**
 * Readers of local Journal rows never take a stub's text for a record, and rows are
 * packed for dropping only when they unpack to exactly the same rows
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub", "Readers of local Journal rows").
 */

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
