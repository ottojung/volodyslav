/**
 * A synchronization that publishes only the nodes it changed reads only the head
 * records whose payloads it uses.
 *
 * The retained replay state keeps head headers, and a cold start holds no head
 * record (`journal_retained/head_header.js`). A synchronization asked for the
 * changed nodes' payloads (`payloads: "changed"`, as the staged publication asks)
 * reads the merge nodes' head records before its cuts and the head records of the
 * changed nodes it did not import after them, and no other. Everything it returns
 * must be what a synchronization over a state holding every record returns.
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
    journalSequenceToString,
    nodeKeyToCanonicalString,
    suffixReaderOf,
} = require("../src/generators/incremental_graph/journal");
const {
    SnapshotIdentityClass,
    synchronizeRetainedJournal,
} = require("../src/generators/incremental_graph/journal_sync");
const {
    isHeadPayloadNotLoadedError,
    serializeRetainedReplayState,
} = require("../src/generators/incremental_graph/journal_retained");
const {
    buildRetainedReplayState,
    deserializeRetainedReplayState,
} = require("./merge_rules_helpers");

const WRITER_LOCAL = "aaaaaaaaa";
const WRITER_PEER = "bbbbbbbbb";
const LOCAL = makeJournalAuthor(WRITER_LOCAL);
const NOW = "2020-01-01T00:00:00.000Z";
const LATER = "2020-01-02T00:00:00.000Z";
const INSTANT = 1700000000000;
const LEAVES = 6;

const NODE_A = { head: "event", args: [{ id: 1 }] };
const NODE_B = { head: "event", args: [{ id: 2 }] };
const NODE_MERGE = { head: "all_events", args: [] };
const KEY_A = nodeKeyToCanonicalString(NODE_A);
const KEY_B = nodeKeyToCanonicalString(NODE_B);
const leafNode = (/** @type {number} */ index) => ({ head: "event", args: [{ id: 10 + index }] });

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
function inputsOf(nodeKeyString) {
    return nodeKeyString === KEY_B ? [KEY_A] : [];
}

/** @param {string} label */
function payloadOf(label) {
    return { type: "entry_description", description: label + " " + "x".repeat(2000) };
}

/**
 * A value and its validation, as one writer retains them.
 * @param {{writer: string, sequence: number, node: object, identifier: string, observed: Array<[string, string]>, basis: Array<{node: object, value: string}>, payload: object}} spec
 */
function materialize(spec) {
    const { writer, sequence, node, identifier, observed, basis, payload } = spec;
    const own = (/** @type {number} */ at) => at > 1 ? [...observed, [writer, String(at - 1)]] : observed;
    const base = writer === WRITER_PEER ? 100 : 0;
    const valueId = writer + ":" + sequence;
    return [
        made(makeValueEvent({
            id: valueId,
            context: makeJournalFrontierFromText(own(sequence)),
            authorityTime: makeAuthorityTime(base + sequence, "0"),
            node,
        }, identifier, payload, NOW, LATER, "compute")),
        made(makeValidateEvent({
            id: writer + ":" + String(sequence + 1),
            context: makeJournalFrontierFromText(own(sequence + 1)),
            authorityTime: makeAuthorityTime(base + sequence + 1, "0"),
            node,
        }, valueId, basis.map((entry) => makeValidationBasisEntry(entry.node, entry.value)), "compute")),
    ];
}

/** The receiver: `A`, `B` proven against that `A`, a merge node and unrelated leaves. */
function receiverRecords() {
    const local = { writer: WRITER_LOCAL, observed: [], basis: [] };
    const records = [
        ...materialize({ ...local, sequence: 1, node: NODE_A, identifier: "1-abcdefghi", payload: payloadOf("a") }),
        ...materialize({
            ...local, sequence: 3, node: NODE_B, identifier: "2-abcdefghi",
            basis: [{ node: NODE_A, value: WRITER_LOCAL + ":1" }], payload: payloadOf("b"),
        }),
        ...materialize({
            ...local, sequence: 5, node: NODE_MERGE, identifier: "99-abcdefghi",
            payload: { type: "all_events", events: [] },
        }),
    ];
    for (let index = 0; index < LEAVES; index += 1) {
        records.push(...materialize({
            ...local, sequence: 7 + 2 * index, node: leafNode(index),
            identifier: String(10 + index) + "-abcdefghi", payload: payloadOf("leaf " + index),
        }));
    }
    return records;
}

const LAST_LOCAL = String(6 + 2 * LEAVES);

/** A peer's newer `A`, which leaves the receiver's `B` proven against an old input. */
function peerRecords() {
    return materialize({
        writer: WRITER_PEER, sequence: 1, node: NODE_A, identifier: "1-abcdefghi",
        observed: [[WRITER_LOCAL, LAST_LOCAL]], basis: [], payload: payloadOf("peer a"),
    });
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

/** The coordinates of the receiver's value records, each a node's head record. */
const HEAD_COORDINATES = new Set(receiverRecords()
    .filter((record) => record.kind === "value")
    .map((record) => journalRecordIdToString(record.id)));

/**
 * The receiver's journal, recording every positioned read, split into head record
 * reads and the others, and every whole-prefix read.
 */
function countingReceiver() {
    const inner = sourceOf(receiverRecords());
    /** @type {string[]} */
    const positioned = [];
    /** @type {string[]} */
    const others = [];
    let prefixReads = 0;
    const source = {
        writers: () => inner.writers(),
        retainedLengthOf: (/** @type {*} */ author) => inner.retainedLengthOf(author),
        prefixReaderOf: (/** @type {*} */ author) => {
            prefixReads += 1;
            return inner.prefixReaderOf(author);
        },
        suffixReaderOf: (/** @type {*} */ author, /** @type {*} */ from) => {
            const coordinate = journalAuthorToString(author) + ":" + journalSequenceToString(from);
            (HEAD_COORDINATES.has(coordinate) ? positioned : others).push(coordinate);
            return suffixReaderOf(inner, author, from);
        },
    };
    return { source, positioned, others, prefixReads: () => prefixReads };
}

/** Two equal states: one built with every record, one decoded from it with headers only. */
async function statesOf() {
    const built = await buildRetainedReplayState({
        source: sourceOf(receiverRecords()), localWriter: LOCAL, currentInputKeysOfNode: inputsOf,
    });
    if ("error" in built) throw built.error;
    const headersOnly = made(deserializeRetainedReplayState(serializeRetainedReplayState(built.state), {
        localWriter: LOCAL, currentInputKeysOfNode: inputsOf,
    }));
    return { full: built.state, headersOnly };
}

/**
 * @param {*} retainedState
 * @param {*} receiver
 * @param {"all" | "changed"} payloads
 */
async function synchronize(retainedState, receiver, payloads) {
    const identity = new SnapshotIdentityClass("v1", "scheme");
    const result = await synchronizeRetainedJournal({
        receiver,
        source: sourceOf(peerRecords()),
        localWriter: LOCAL,
        committed: {
            localWriter: LOCAL,
            writerHead: makeJournalSequence(LAST_LOCAL),
            committedFrontier: makeJournalFrontierFromText([[WRITER_LOCAL, LAST_LOCAL]]),
            authorityHighWater: makeAuthorityTime(1000, "0"),
            allocatorWatermark: 0,
        },
        observedHighWater: makeAuthorityTime(1000, "0"),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: inputsOf,
        receiverIdentity: identity,
        sourceIdentity: identity,
        retainedState,
        payloads,
    });
    if ("error" in result) throw result.error;
    return result.outcome;
}

/**
 * Everything the outcome carries, with the payloads of the present changed nodes,
 * which are the ones a staged publication reads.
 * @param {*} outcome
 */
function comparable(outcome) {
    return {
        occurrences: outcome.projection.occurrences.map((/** @type {*} */ occurrence) => [
            occurrence.nodeKeyString,
            journalRecordIdToString(occurrence.valueId),
            occurrence.nodeIdentifier,
            occurrence.createdAt,
            occurrence.modifiedAt,
            occurrence.fresh,
            [...occurrence.validInputs].sort(),
            outcome.changedNodes.has(occurrence.nodeKeyString) ? JSON.stringify(occurrence.payload) : "",
        ]),
        changed: [...outcome.changedNodes].sort(),
        lastNodeIndex: outcome.projection.lastNodeIndex,
        selfProofReady: [...outcome.projection.selfProofReadyNodes].sort(),
        stateAdvancing: outcome.stateAdvancing,
        authored: outcome.publication.records.map(encodeJournalRecord),
        retained: serializeRetainedReplayState(outcome.retainedState),
    };
}

/**
 * @param {() => unknown} read
 * @returns {unknown}
 */
function thrownBy(read) {
    try {
        read();
    } catch (error) {
        return error;
    }
    return undefined;
}

describe("a synchronization that publishes only the changed nodes", () => {
    test("reads the head rows of the merge node and the changed retained node only", async () => {
        const { full, headersOnly } = await statesOf();
        const everything = countingReceiver();
        const expected = await synchronize(full, everything.source, "all");
        expect(everything.positioned).toEqual([]);

        const changed = countingReceiver();
        const actual = await synchronize(headersOnly, changed.source, "changed");

        // The merge node before the cuts, then `B`, which the peer's `A` made stale.
        // `A`'s new head was imported, so it is not read; the leaves are not read.
        expect(changed.positioned).toEqual([WRITER_LOCAL + ":5", WRITER_LOCAL + ":3"]);
        expect(changed.others).toEqual(everything.others);
        expect(changed.prefixReads()).toBe(everything.prefixReads());
        expect(actual.changedNodes).toContain(KEY_A);
        expect(actual.changedNodes).toContain(KEY_B);
        expect(comparable(actual)).toEqual(comparable(expected));
        expect(headersOnly.headRecords).toBeUndefined();
    });

    test("reads every head row when it publishes the whole projection", async () => {
        const { headersOnly } = await statesOf();
        const receiver = countingReceiver();
        await synchronize(headersOnly, receiver.source, "all");
        expect(receiver.positioned).toHaveLength(LEAVES + 3);
    });

    test("an unchanged node's payload cannot be read, and the changed ones are the records'", async () => {
        const { headersOnly } = await statesOf();
        const outcome = await synchronize(headersOnly, countingReceiver().source, "changed");
        const mergeKey = nodeKeyToCanonicalString(NODE_MERGE);
        const unchanged = outcome.projection.occurrences.filter(
            (/** @type {*} */ occurrence) =>
                !outcome.changedNodes.has(occurrence.nodeKeyString) && occurrence.nodeKeyString !== mergeKey
        );
        expect(unchanged).toHaveLength(LEAVES);
        for (const occurrence of unchanged) {
            expect(isHeadPayloadNotLoadedError(thrownBy(() => occurrence.payload))).toBe(true);
        }
        const byNode = new Map(outcome.projection.occurrences.map(
            (/** @type {*} */ occurrence) => [occurrence.nodeKeyString, occurrence]
        ));
        expect(byNode.get(KEY_A)?.payload).toEqual(payloadOf("peer a"));
        expect(byNode.get(KEY_B)?.payload).toEqual(payloadOf("b"));
        expect(byNode.get(mergeKey)?.payload).toEqual({ type: "all_events", events: [] });
    });

    test("a state that holds every record reads nothing", async () => {
        const { full } = await statesOf();
        const receiver = countingReceiver();
        await synchronize(full, receiver.source, "changed");
        expect(receiver.positioned).toEqual([]);
    });
});
