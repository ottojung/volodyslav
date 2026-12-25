/**
 * For a node without a merge rule, the `values` row a device writes for its own value
 * holds the same bytes as the payload of the Journal record that published it, once
 * that payload is lowered into a row the way synchronization lowers it
 * (`docs/specs/skrynia-local-storage-limit.md`, "The stub").
 *
 * The storage-limit design rests on this: a dropped row comes back from the record,
 * and its SHA-256 is checked against the one the stub kept.
 */

const { createHash } = require("crypto");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph } = require("../src/generators/incremental_graph");
const { decodeJournalOccurrenceText, makeJournalRecordKey } = require("../src/generators/incremental_graph/journal_store");
const { parseJournalRecordId } = require("../src/generators/incremental_graph/journal");
const allEvents = require("../src/generators/individual/all_events/wrapper");
const eventContextComputor = require("../src/generators/individual/event_context/wrapper").computor;
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { mergeEvents } = require("./all_events_test_helpers");
const { metaEventsComputor } = require("./meta_events_test_computor");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubLogger } = require("./stubs");

const CREATOR = { name: "tester", uuid: "0f6c1a1e-0000-4000-8000-000000000000", version: "1.0.0" };
const sha = (text) => createHash("sha256").update(text).digest("hex");

function nodeDefs() {
    return [
        {
            output: "all_events", inputs: [], computor: allEvents.computor,
            merge: require("../src/generators/individual").allEvents.merge,
            isDeterministic: false, hasSideEffects: false,
        },
        { output: "meta_events", inputs: ["all_events"], computor: metaEventsComputor, isDeterministic: true, hasSideEffects: false },
        { output: "event_context", inputs: ["meta_events"], computor: eventContextComputor, isDeterministic: true, hasSideEffects: false },
    ];
}

test("a device's own values row equals the lowered payload of its current value record", async () => {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    const db = await getRootDatabase(capabilities);
    try {
        const graph = await createIncrementalGraph(capabilities, db, nodeDefs());
        await mergeEvents(graph, [
            { id: eventId.fromString("aaaaaaaaa:1"), date: fromISOString("2026-12-25T09:00:00.000+02:00"),
                original: "food [certainty 9] tea", input: "food [certainty 9] tea", creator: CREATOR },
            { id: eventId.fromString("aaaaaaaaa:2"), date: fromISOString("2026-12-25T10:30:15.250Z"),
                original: "food [certainty 8] Ünïcödé café — tea", input: "food [certainty 8] Ünïcödé café — tea", creator: CREATOR },
        ]);
        await graph.pull("event_context", []);

        const storage = db.getSchemaStorage();
        const lookup = db.getActiveIdentifierLookup();
        /** @type {Record<string, boolean>} */
        const same = {};
        for await (const key of storage.journal.keys()) {
            if (!String(key).startsWith("occurrence|")) continue;
            const occurrence = decodeJournalOccurrenceText(await storage.journal.get(key));
            if (occurrence instanceof Error) throw occurrence;
            const id = parseJournalRecordId(occurrence.valueId);
            if (id instanceof Error) throw id;
            const recordKey = makeJournalRecordKey(id.author, id.sequence);
            if (recordKey instanceof Error) throw recordKey;
            const record = JSON.parse(String(await storage.journal.get(recordKey)));
            const identifier = lookup.keyToId.get(occurrence.node);
            if (identifier === undefined) throw new Error("no identifier for " + occurrence.node);
            // The row's stored bytes, read without decoding them.
            const rowText = String(await db._rawTextInSublevel(db.currentReplicaName(), "!values!" + identifier));
            const loweredText = JSON.stringify(JSON.parse(JSON.stringify(record.payload)));
            same[occurrence.node] = sha(rowText) === sha(loweredText);
        }
        const nodes = Object.keys(same).sort();
        expect(nodes.length).toBeGreaterThanOrEqual(3);
        // A merge node's row is the fold of its changes, not the payload of one record.
        const expected = Object.fromEntries(nodes.map((node) => [node, !node.includes("all_events")]));
        expect(same).toEqual(expected);
    } finally {
        await db.close();
    }
});
