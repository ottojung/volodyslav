/**
 * The Journal holds a node value as opaque JSON; the graph checks it.
 *
 * The record layer, the codec, well-formedness and replay accept any plain JSON
 * payload, including one of a shape `database/computed_value.js` does not know, so
 * nothing in the Journal depends on what a node's value looks like. The graph keeps
 * its values as `ComputedValue` and refuses a value which is not one where it enters
 * the graph: a computor's result, and a payload a Journal projection lowers into a
 * replica, as a synchronization does.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    currentFormatValidateRecord,
    encodeJournalRecord,
    isJournalError,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeUnionSource,
    makeValidateEvent,
    makeValueEvent,
    nodeKeyToCanonicalString,
    tryDecodeJournalRecord,
    validateJournalReplica,
} = require("../src/generators/incremental_graph/journal");
const { makeReplicaSource } = require("../src/generators/incremental_graph/journal/oracle");
const {
    computedValueViolation,
    getRootDatabase,
    isInvalidComputedValueError,
    renderToFilesystem,
    scanFromFilesystem,
} = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, mergeOfNodeDefs } = require("../src/generators/incremental_graph");
const { isInvalidComputorReturnValue } = require("../src/generators/incremental_graph/errors");
const { syncJournalReceiverToSource } = require("../src/generators/incremental_graph/journal_publish");
const { fromISOString } = require("../src/datetime");
const { projectRetainedJournal } = require("./merge_rules_helpers");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

const NOW = "2020-01-01T00:00:00.000Z";
const WRITER_A = "aaaaaaaaa";
const WRITER_B = "bbbbbbbbb";

/** A node of a test-only family, whose values no graph value shape describes. */
const NODE_ODD = { head: "odd_tally", args: [] };
const NODE_OTHER = { head: "odd_note", args: [] };

/** A payload of a shape `computed_value.js` does not know. */
const ODD_PAYLOAD = Object.freeze({ tally: [3, 1, 4], note: "unknown to the graph", nested: { deep: [null, true] } });

/**
 * @param {string} id
 * @param {Array<[string, string]>} context
 * @param {object} node
 * @param {string} identifier
 * @param {unknown} payload
 * @param {number} physical
 */
function valueAt(id, context, node, identifier, payload, physical) {
    return makeValueEvent(
        { id, context: makeJournalFrontierFromText(context), authorityTime: makeAuthorityTime(physical, "0"), node },
        identifier,
        payload,
        NOW,
        NOW,
        "compute"
    );
}

/**
 * @param {string} id
 * @param {Array<[string, string]>} context
 * @param {object} node
 * @param {string} valueId
 * @param {number} physical
 */
function certificateAt(id, context, node, valueId, physical) {
    return makeValidateEvent(
        { id, context: makeJournalFrontierFromText(context), authorityTime: makeAuthorityTime(physical, "0"), node },
        valueId,
        [],
        "compute"
    );
}

/** @param {unknown} value */
function required(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

/** The current schema of the Journal fixture: both test-only nodes have no inputs. */
function currentInputsOf(nodeKeyString) {
    return [nodeKeyToCanonicalString(NODE_ODD), nodeKeyToCanonicalString(NODE_OTHER)].includes(nodeKeyString)
        ? []
        : undefined;
}

/** @param {{occurrences: ReadonlyArray<{nodeKeyString: string, payload: unknown}>}} projection */
function payloadsOf(projection) {
    return Object.fromEntries(projection.occurrences.map((occurrence) => [occurrence.nodeKeyString, occurrence.payload]));
}

describe("the Journal holds a payload as opaque JSON", () => {
    test("a payload of a shape the graph does not know is a valid value record, and survives the codec", () => {
        expect(computedValueViolation(ODD_PAYLOAD)).toBeDefined();
        const record = required(valueAt(WRITER_A + ":1", [], NODE_ODD, "1-" + WRITER_A, ODD_PAYLOAD, 1000));
        expect(record.payload).toEqual(ODD_PAYLOAD);
        expect(Object.isFrozen(record.payload)).toBe(true);
        expect(record.payload).not.toBe(ODD_PAYLOAD);

        const text = encodeJournalRecord(record);
        expect(currentFormatValidateRecord(JSON.parse(text))).toBeUndefined();
        const decoded = required(tryDecodeJournalRecord(text));
        expect(decoded.payload).toEqual(ODD_PAYLOAD);
        expect(encodeJournalRecord(decoded)).toBe(text);
    });

    test("a payload which is not an object is opaque JSON too", () => {
        for (const payload of [7, "text", null, [1, "two"], false]) {
            const record = required(valueAt(WRITER_A + ":1", [], NODE_ODD, "1-" + WRITER_A, payload, 1000));
            expect(record.payload).toEqual(payload);
            const decoded = required(tryDecodeJournalRecord(encodeJournalRecord(record)));
            expect(decoded.payload).toEqual(payload);
        }
    });

    test("the record holds what JSON.stringify writes for a value which is not plain JSON", () => {
        const live = { when: fromISOString("2020-01-01T09:00:00.000Z"), skipped: undefined, kept: 1 };
        const record = required(valueAt(WRITER_A + ":1", [], NODE_ODD, "1-" + WRITER_A, live, 1000));
        expect(record.payload).toEqual({ when: { _luxonDateTime: "2020-01-01T09:00:00.000Z" }, kept: 1 });
        const decoded = required(tryDecodeJournalRecord(encodeJournalRecord(record)));
        expect(decoded.payload).toEqual(record.payload);
    });

    test("a payload with no JSON form is refused", () => {
        for (const payload of [undefined, () => 1, BigInt(1)]) {
            expect(isJournalError(valueAt(WRITER_A + ":1", [], NODE_ODD, "1-" + WRITER_A, payload, 1000))).toBe(true);
        }
    });

    test("replay of one device's history, and of its union with another device's, gives the payload as written", async () => {
        const historyA = [
            required(valueAt(WRITER_A + ":1", [], NODE_ODD, "1-" + WRITER_A, ODD_PAYLOAD, 1000)),
            required(certificateAt(WRITER_A + ":2", [[WRITER_A, "1"]], NODE_ODD, WRITER_A + ":1", 1001)),
        ];
        const historyB = [
            required(valueAt(WRITER_B + ":1", [], NODE_OTHER, "1-" + WRITER_B, [42, "b"], 2000)),
            required(certificateAt(WRITER_B + ":2", [[WRITER_B, "1"]], NODE_OTHER, WRITER_B + ":1", 2001)),
        ];
        const replicaA = makeJournalReplica([[WRITER_A, historyA]]);
        const replicaB = makeJournalReplica([[WRITER_B, historyB]]);
        expect(validateJournalReplica(replicaA)).toBeUndefined();

        const alone = required(await projectRetainedJournal({
            source: makeReplicaSource(replicaA),
            localWriter: makeJournalAuthor(WRITER_A),
            currentInputKeysOfNode: currentInputsOf,
        }));
        expect(payloadsOf(alone)).toEqual({ [nodeKeyToCanonicalString(NODE_ODD)]: ODD_PAYLOAD });

        const joined = required(await projectRetainedJournal({
            source: makeUnionSource([makeReplicaSource(replicaB), makeReplicaSource(replicaA)]),
            localWriter: makeJournalAuthor(WRITER_B),
            currentInputKeysOfNode: currentInputsOf,
        }));
        expect(payloadsOf(joined)).toEqual({
            [nodeKeyToCanonicalString(NODE_ODD)]: ODD_PAYLOAD,
            [nodeKeyToCanonicalString(NODE_OTHER)]: [42, "b"],
        });
    });
});

/** @param {string} label */
function capabilitiesFor(label) {
    fs.mkdtempSync(path.join(os.tmpdir(), `journal-opaque-payload-${label}-`));
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/** @param {() => Promise<unknown>} computor */
function nodeDefsWith(computor) {
    return [
        { output: "count", inputs: [], computor, isDeterministic: true, hasSideEffects: false },
        {
            output: "other",
            inputs: [],
            computor: async () => ({ type: "events_count", count: 5 }),
            isDeterministic: true,
            hasSideEffects: false,
        },
    ];
}

const VALID_DEFS = nodeDefsWith(async () => ({ type: "events_count", count: 1 }));

/**
 * Every rendered file under `directory`.
 * @param {string} directory
 * @returns {string[]}
 */
function filesUnder(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(directory, entry.name);
        return entry.isDirectory() ? filesUnder(full) : [full];
    });
}

/**
 * Render `source`'s active replica, make the persisted value record of `count` hold a
 * malformed `events_count` payload, and scan the result into `receiver`'s inactive
 * replica, so the receiver holds a source snapshot with that record.
 */
async function holdTamperedSnapshotOf(capabilities, source, receiver) {
    const workTree = await capabilities.creator.createTemporaryDirectory();
    try {
        const directory = path.join(workTree, "r");
        await renderToFilesystem(capabilities, source, directory, source.currentReplicaName());
        let tampered = 0;
        for (const file of filesUnder(path.join(directory, "journal"))) {
            if (!path.basename(file).startsWith("record|")) continue;
            const record = JSON.parse(fs.readFileSync(file, "utf8"));
            if (record.kind !== "value" || JSON.parse(record.node).head !== "count") continue;
            record.payload = { type: "events_count", count: "one" };
            fs.writeFileSync(file, JSON.stringify(record));
            tampered += 1;
        }
        expect(tampered).toBeGreaterThan(0);
        await scanFromFilesystem(capabilities, receiver, directory, receiver.otherReplicaName());
    } finally {
        await capabilities.deleter.deleteDirectory(workTree);
    }
}

describe("the graph checks a node value where it enters the graph", () => {
    test("a computor result which is not a valid value of its declared shape is refused", async () => {
        const capabilities = capabilitiesFor("computor");
        const db = await getRootDatabase(capabilities);
        try {
            const graph = await createIncrementalGraph(
                capabilities,
                db,
                nodeDefsWith(async () => ({ type: "events_count", count: "one" }))
            );
            const error = await graph.pull("count").then(() => undefined, (thrown) => thrown);
            expect(isInvalidComputorReturnValue(error)).toBe(true);
            expect(String(error)).toContain("payload.count must be a number");
            expect(await graph.pull("other")).toEqual({ type: "events_count", count: 5 });
        } finally {
            await db.close();
        }
    });

    test("a computor result of a shape the graph does not know is refused", async () => {
        const capabilities = capabilitiesFor("unknown");
        const db = await getRootDatabase(capabilities);
        try {
            const graph = await createIncrementalGraph(capabilities, db, nodeDefsWith(async () => ODD_PAYLOAD));
            await expect(graph.pull("count")).rejects.toThrow("payload");
        } finally {
            await db.close();
        }
    });

    test("a synchronization whose projection holds a malformed value is refused, and the receiver keeps its graph", async () => {
        const capabilitiesA = capabilitiesFor("receiver");
        const capabilitiesB = capabilitiesFor("source");
        const a = await getRootDatabase(capabilitiesA);
        const b = await getRootDatabase(capabilitiesB);
        try {
            const graphA = await createIncrementalGraph(capabilitiesA, a, VALID_DEFS);
            expect(await graphA.pull("other")).toEqual({ type: "events_count", count: 5 });
            const graphB = await createIncrementalGraph(capabilitiesB, b, VALID_DEFS);
            expect(await graphB.pull("count")).toEqual({ type: "events_count", count: 1 });

            capabilitiesA.datetime.setDateTime(fromISOString("2024-01-02T00:00:00.000Z"));
            await holdTamperedSnapshotOf(capabilitiesA, b, a);
            const activeBefore = a.currentReplicaName();
            const error = await syncJournalReceiverToSource({
                database: a,
                capabilities: capabilitiesA,
                receiver: a.currentReplicaName(),
                source: a.otherReplicaName(),
                mergeOf: mergeOfNodeDefs(VALID_DEFS),
            }).then(() => undefined, (thrown) => thrown);
            expect(isInvalidComputedValueError(error)).toBe(true);
            expect(String(error)).toContain("payload.count must be a number");

            expect(a.currentReplicaName()).toBe(activeBefore);
            const reopened = await createIncrementalGraph(capabilitiesA, a, VALID_DEFS);
            expect(await reopened.pull("other")).toEqual({ type: "events_count", count: 5 });
            expect(await reopened.pull("count")).toEqual({ type: "events_count", count: 1 });
        } finally {
            await a.close();
            await b.close();
        }
    });
});
