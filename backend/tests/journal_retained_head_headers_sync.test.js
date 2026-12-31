/**
 * Synchronization and reset over a retained replay state that holds head headers only.
 *
 * A cold start keeps each head as a header, without its payload
 * (`journal_retained/head_header.js`). Synchronization and reset read the head
 * records back from the receiver for their own duration, so their results must be
 * exactly the results over a state built with every record in memory, and a full
 * projection over headers alone must refuse rather than project without payloads.
 */

const {
    encodeJournalRecord,
    journalAuthorToString,
    journalRecordIdToString,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeJournalSequence,
    makeReplicaSource,
    makeValidateEvent,
    makeValidationBasisEntry,
    makeValueEvent,
    nodeKeyToCanonicalString,
} = require("../src/generators/incremental_graph/journal");
const {
    SnapshotIdentityClass,
    synchronizeRetainedJournal,
} = require("../src/generators/incremental_graph/journal_sync");
const { makeResetSource, resetToSource } = require("../src/generators/incremental_graph/journal_reset");
const {
    forkRetainedReplayState,
    projectRetainedReplay,
    serializeRetainedReplayState,
} = require("../src/generators/incremental_graph/journal_retained");
const {
    buildRetainedReplayState,
    deserializeRetainedReplayState,
    projectRetainedJournal,
} = require("./merge_rules_helpers");

const NODE_A = { head: "event", args: [{ id: 1 }] };
const NODE_B = { head: "event", args: [{ id: 2 }] };
const KEY_B = nodeKeyToCanonicalString(NODE_B);
const KEY_A = nodeKeyToCanonicalString(NODE_A);
const WRITER_LOCAL = "aaaaaaaaa";
const WRITER_PEER = "bbbbbbbbb";
const LOCAL = makeJournalAuthor(WRITER_LOCAL);
const PEER = makeJournalAuthor(WRITER_PEER);
const NOW = "2020-01-01T00:00:00.000Z";
const LATER = "2020-01-02T00:00:00.000Z";
const INSTANT = 1700000000000;
const LOCAL_PAYLOAD = { type: "entry_description", description: "local " + "l".repeat(20000) };
const PEER_PAYLOAD = { type: "entry_description", description: "peer " + "p".repeat(20000) };

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function made(value) {
    if (value instanceof Error) throw new Error("the fixture built an invalid value: " + value.message);
    return value;
}

/** @param {string} nodeKeyString */
function chainInputs(nodeKeyString) {
    return nodeKeyString === KEY_B ? [KEY_A] : [];
}

/**
 * A value and its validation, as one writer retains them.
 * @param {string} writer
 * @param {number} sequence
 * @param {object} node
 * @param {Array<[string, string]>} observed
 * @param {Array<{node: object, value: string}>} basis
 * @param {object} payload
 */
function materialize(writer, sequence, node, observed, basis, payload) {
    const own = (/** @type {number} */ at) => at > 1 ? [...observed, [writer, String(at - 1)]] : observed;
    const base = writer === WRITER_PEER ? 100 : 0;
    const valueId = writer + ":" + sequence;
    return [
        made(makeValueEvent({
            id: valueId,
            context: makeJournalFrontierFromText(own(sequence)),
            authorityTime: makeAuthorityTime(base + sequence, "0"),
            node,
        }, String(node.args[0].id) + "-abcdefghi", payload, NOW, LATER, "compute")),
        made(makeValidateEvent({
            id: writer + ":" + String(sequence + 1),
            context: makeJournalFrontierFromText(own(sequence + 1)),
            authorityTime: makeAuthorityTime(base + sequence + 1, "0"),
            node,
        }, valueId, basis.map((entry) => makeValidationBasisEntry(entry.node, entry.value)), "compute")),
    ];
}

/** The receiver: `A`, and `B` proven against that `A`. */
function receiverRecords() {
    return [
        ...materialize(WRITER_LOCAL, 1, NODE_A, [], [], LOCAL_PAYLOAD),
        ...materialize(WRITER_LOCAL, 3, NODE_B, [], [{ node: NODE_A, value: WRITER_LOCAL + ":1" }], LOCAL_PAYLOAD),
    ];
}

/** A peer's newer `A`, which leaves the receiver's `B` proven against an old input. */
function peerRecords() {
    return materialize(WRITER_PEER, 1, NODE_A, [[WRITER_LOCAL, "4"]], [], PEER_PAYLOAD);
}

/** @param {ReadonlyArray<import("../src/generators/incremental_graph/journal").JournalRecord>} records */
function sourceOf(records) {
    /** @type {Map<string, import("../src/generators/incremental_graph/journal").JournalRecord[]>} */
    const byWriter = new Map();
    for (const record of records) {
        const name = journalAuthorToString(record.id.author);
        byWriter.set(name, [...(byWriter.get(name) ?? []), record]);
    }
    return makeReplicaSource(made(makeJournalReplica([...byWriter.entries()])));
}

/** Two equal states: one built with every record, one decoded from it with headers only. */
async function statesOf() {
    const built = await buildRetainedReplayState({
        source: sourceOf(receiverRecords()), localWriter: LOCAL, currentInputKeysOfNode: chainInputs,
    });
    if ("error" in built) throw built.error;
    const headersOnly = made(deserializeRetainedReplayState(serializeRetainedReplayState(built.state), {
        localWriter: LOCAL, currentInputKeysOfNode: chainInputs,
    }));
    return { full: built.state, headersOnly };
}

function committed() {
    return {
        localWriter: LOCAL,
        writerHead: makeJournalSequence("4"),
        committedFrontier: makeJournalFrontierFromText([[WRITER_LOCAL, "4"]]),
        authorityHighWater: makeAuthorityTime(1000, "0"),
        allocatorWatermark: 0,
    };
}

/** @param {*} outcome */
function comparable(outcome) {
    return {
        occurrences: outcome.projection.occurrences.map((/** @type {*} */ occurrence) => [
            occurrence.nodeKeyString,
            journalRecordIdToString(occurrence.valueId),
            JSON.stringify(occurrence.payload),
            occurrence.fresh,
            [...occurrence.validInputs].sort(),
        ]),
        authored: outcome.publication.records.map(encodeJournalRecord),
    };
}

/** @param {*} retainedState */
async function synchronize(retainedState) {
    const identity = new SnapshotIdentityClass("v1", "scheme");
    const result = await synchronizeRetainedJournal({
        receiver: sourceOf(receiverRecords()),
        source: sourceOf(peerRecords()),
        localWriter: LOCAL,
        committed: committed(),
        observedHighWater: makeAuthorityTime(1000, "0"),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: chainInputs,
        receiverIdentity: identity,
        sourceIdentity: identity,
        retainedState,
    });
    if ("error" in result) throw result.error;
    return result.outcome;
}

/** @param {*} retainedState */
async function reset(retainedState) {
    const journal = sourceOf([...receiverRecords(), ...peerRecords()]);
    const projection = made(await projectRetainedJournal({
        source: journal, localWriter: PEER, currentInputKeysOfNode: chainInputs,
    }));
    const result = await resetToSource({
        receiver: sourceOf(receiverRecords()),
        retainedState,
        source: makeResetSource({ databaseVersion: "v1", graphSchemeString: "scheme", journal, projection }),
        localWriter: LOCAL,
        committed: committed(),
        observedHighWater: makeAuthorityTime(1000, "0"),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: chainInputs,
        receiverIdentity: new SnapshotIdentityClass("v1", "scheme"),
    });
    if ("error" in result) throw result.error;
    return result.outcome;
}

describe("a retained state of head headers", () => {
    test("holds no payload and refuses a full projection without its head records", async () => {
        const { headersOnly } = await statesOf();
        expect(headersOnly.headRecords).toBeUndefined();
        for (const head of headersOnly.heads.values()) {
            expect(Object.keys(head.winner)).not.toContain("payload");
        }
        const projected = projectRetainedReplay(forkRetainedReplayState(headersOnly));
        expect(projected).toHaveProperty("error");
        expect(String(projected.error.message)).toMatch(/head records/);
    });

    test("synchronizes exactly as a state with every record does, and keeps no record after", async () => {
        const { full, headersOnly } = await statesOf();
        const expected = comparable(await synchronize(full));
        const actual = await synchronize(headersOnly);
        expect(actual.stateAdvancing).toBe(true);
        expect(comparable(actual)).toEqual(expected);
        expect(actual.projection.occurrences.map((occurrence) => occurrence.payload))
            .toContainEqual(PEER_PAYLOAD);
        expect(headersOnly.headRecords).toBeUndefined();
        expect(full.headRecords).toBeDefined();
        expect(serializeRetainedReplayState(headersOnly)).toEqual(serializeRetainedReplayState(full));
    });

    test("resets exactly as a state with every record does, and keeps no record after", async () => {
        const { full, headersOnly } = await statesOf();
        const expected = comparable(await reset(full));
        const actual = await reset(headersOnly);
        expect(comparable(actual)).toEqual(expected);
        expect(headersOnly.headRecords).toBeUndefined();
        expect(serializeRetainedReplayState(headersOnly)).toEqual(serializeRetainedReplayState(full));
    });

    test("a head record that no longer matches its header is refused by synchronization", async () => {
        const { headersOnly } = await statesOf();
        const altered = receiverRecords().map((record) =>
            journalRecordIdToString(record.id) === WRITER_LOCAL + ":3"
                ? made(makeValueEvent({
                    id: record.id, context: record.context,
                    authorityTime: record.authorityTime, node: record.node,
                }, "2-abcdefghi", { type: "entry_description", description: "forged" }, NOW, LATER, "compute"))
                : record);
        const identity = new SnapshotIdentityClass("v1", "scheme");
        const before = serializeRetainedReplayState(headersOnly);
        const result = await synchronizeRetainedJournal({
            receiver: sourceOf(altered),
            source: sourceOf(peerRecords()),
            localWriter: LOCAL,
            committed: committed(),
            observedHighWater: makeAuthorityTime(1000, "0"),
            publicationInstant: INSTANT,
            currentInputKeysOfNode: chainInputs,
            receiverIdentity: identity,
            sourceIdentity: identity,
            retainedState: headersOnly,
        });
        expect(result).toHaveProperty("error");
        expect(String(result.error.message)).toMatch(/differs from the committed shard hash/);
        expect(serializeRetainedReplayState(headersOnly)).toEqual(before);
    });
});
