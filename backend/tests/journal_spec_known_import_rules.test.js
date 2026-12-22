/**
 * KNOWN DEPARTURE: the test below is declared with `test.failing` because the
 * current code does not yet follow the cited spec rule. Jest reports it as passing
 * while the code still departs from the rule. When the code is fixed, Jest reports
 * it as failing: change `test.failing` to `test` then.
 *
 * Journal spec check: the well-formedness rules that synchronization admission applies
 * to imported records, compared with the owning rule text.
 *
 * Each test states the rule it checks, then asserts what the owning specification
 * requires. A failing test here is a demonstrated departure of the shipped
 * admission path from the rule.
 */

const {
    isJournalRecordValidationError,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeValidateEvent,
    makeValidationBasisEntry,
    makeValueEvent,
    makeWriterStateRecord,
    nodeKeyToCanonicalString,
    validateJournalReplica,
} = require("../src/generators/incremental_graph/journal");
const {
    validateImportedRecord,
} = require("../src/generators/incremental_graph/journal_sync/admission");

const NOW = "2020-01-01T00:00:00.000Z";
const NODE_K = { head: "event", args: [{ id: 1 }] };
const NODE_D = { head: "event", args: [{ id: 2 }] };
const NODE_E = { head: "event", args: [{ id: 3 }] };
const KEY_K = nodeKeyToCanonicalString(NODE_K);
const KEY_D = nodeKeyToCanonicalString(NODE_D);
const KEY_E = nodeKeyToCanonicalString(NODE_E);

function must(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

function context(coordinates) {
    return must(makeJournalFrontierFromText(coordinates));
}

function value(id, coordinates, node, physical, identifier) {
    return must(makeValueEvent(
        { id, context: context(coordinates), authorityTime: makeAuthorityTime(physical, "0"), node },
        identifier,
        { type: "entry_description", description: id },
        NOW,
        NOW,
        "compute"
    ));
}

/**
 * A history authored under an OLD schema in which K's only input was D:
 * A:1 = value(D), A:2 = value(K), A:3 = validate(K, basis {D: A:1}, "compute").
 */
function oldSchemaHistory() {
    const d = value("bbbbbbbbb:1", [], NODE_D, 1000, "2-abcdefghi");
    const k = value("bbbbbbbbb:2", [["bbbbbbbbb", "1"]], NODE_K, 2000, "1-abcdefghi");
    const certificate = must(makeValidateEvent(
        {
            id: "bbbbbbbbb:3",
            context: context([["bbbbbbbbb", "2"]]),
            authorityTime: makeAuthorityTime(3000, "0"),
            node: NODE_K,
        },
        "bbbbbbbbb:2",
        [makeValidationBasisEntry(NODE_D, "bbbbbbbbb:1")],
        "compute"
    ));
    return [d, k, certificate];
}

/** The CURRENT schema after a migration: K now reads D and E. */
function currentSchema(nodeKeyString) {
    if (nodeKeyString === KEY_K) {
        return [KEY_D, KEY_E].sort();
    }
    return [];
}

describe("Journal spec: synchronization admission versus well-formedness", () => {
    test.failing("rule WF:79 / errors:96 — a historical certificate whose input set differs from the current schema is not corrupt", () => {
        const records = oldSchemaHistory();
        const writer = must(makeJournalAuthor("bbbbbbbbb"));
        // Whole-history well-formedness accepts it, as the rule requires.
        expect(validateJournalReplica(must(makeJournalReplica([[writer, records]])))).toBeUndefined();

        // Migration rewrites history representation but keeps the certificate's
        // explicit input set (incremental-graph-journal-examples.md:131), and
        // replicas migrate independently and then synchronize normally
        // (incremental-graph-journal-migrations.md §9 line 499, §20). So the
        // receiver can be offered exactly this record as part of a foreign
        // writer's not-yet-shared suffix. Admitting it must not fail merely
        // because the explicit input set is not the current one.
        const frontier = context([["bbbbbbbbb", "3"]]);
        const failures = records.map((record) => validateImportedRecord(record, frontier, currentSchema));
        expect(failures.map((failure) => (failure === undefined ? "ok" : failure.message))).toEqual([
            "ok",
            "ok",
            "ok",
        ]);
    });

    test.failing("rule WF:79 — a historical certificate on a node family the current schema removed is not corrupt", () => {
        const records = oldSchemaHistory();
        // After migration the family of K is gone from the schema entirely.
        const removedFamily = () => undefined;
        const frontier = context([["bbbbbbbbb", "3"]]);
        const failure = validateImportedRecord(records[2], frontier, removedFamily);
        expect(failure === undefined ? "ok" : failure.message).toBe("ok");
    });

    test.failing("rule WF:255-262 / replay:529 — import rejects a decreasing writer-state watermark", () => {
        const first = must(makeWriterStateRecord("bbbbbbbbb:1", 7));
        const second = must(makeWriterStateRecord("bbbbbbbbb:2", 3));
        const writer = must(makeJournalAuthor("bbbbbbbbb"));
        // Whole-history well-formedness rejects it, as the rule requires.
        expect(
            isJournalRecordValidationError(
                validateJournalReplica(must(makeJournalReplica([[writer, [first, second]]])))
            )
        ).toBe(true);
        // Synchronization admission validates each imported record on its own
        // and keeps no per-writer watermark, so the decrease is admitted.
        const frontier = context([["bbbbbbbbb", "2"]]);
        const rejected = [first, second].some(
            (record) => validateImportedRecord(record, frontier, currentSchema) !== undefined
        );
        expect(rejected).toBe(true);
    });

});
