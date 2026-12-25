/**
 * Reset of a receiver whose merge nodes differ from the source's.
 *
 * `incremental-graph-journal-reset.md` §Merge nodes: a merge node's value is the fold
 * of its merge records over its selected `ValueEvent`'s payload, so a reset cannot
 * give it the target's value by authoring a `ValueEvent`. Reset authors one
 * `MergeEvent(reason="reset")` which turns the receiver's current value into the
 * target's. These tests check that after a reset the receiver's value of a merge node
 * equals the source's, including the removal of entries only the receiver held, and
 * that the reset's own committed-result check (`checkTargetEquivalence`) accepts it:
 * `resetToSource` refuses a result which differs from the target.
 */

const {
    makeAuthorityTime,
    makeDeleteEvent,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeJournalSequence,
    makeMergeEvent,
    makeReplicaSource,
    makeValueEvent,
    nodeKeyToCanonicalString,
    journalRecordIdToString,
} = require("../src/generators/incremental_graph/journal");
const { SnapshotIdentityClass } = require("../src/generators/incremental_graph/journal_sync");
const {
    makeResetSource,
    resetToSource,
} = require("../src/generators/incremental_graph/journal_reset");
const { declarativeProject } = require("./oracle_declarative_reference");
const { buildRetainedReplayState, defaultMergeOf, projectRetainedJournal } = require("./merge_rules_helpers");
const { mergeIntentsOf } = require("../src/generators/incremental_graph/migration_merge");

const ALL_EVENTS = { head: "all_events", args: [] };
const DELETED = { head: "deleted_entries", args: [] };
const KEY_ALL = nodeKeyToCanonicalString(ALL_EVENTS);
const KEY_DELETED = nodeKeyToCanonicalString(DELETED);
const LOCAL = "aaaaaaaaa";
const PEER = "bbbbbbbbb";
const NOW = "2020-01-01T00:00:00.000Z";
const LATER = "2020-01-02T00:00:00.000Z";
const INSTANT = 1700000000000;

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function made(value) {
    if (value instanceof Error) throw value;
    return value;
}

/**
 * @param {string} id
 * @param {Array<[string, string]>} context
 * @param {number} physical
 * @param {object} node
 */
function fields(id, context, physical, node) {
    return { id, context: makeJournalFrontierFromText(context), authorityTime: made(makeAuthorityTime(physical, "0")), node };
}

/** @param {string} id @param {string} [date] */
function entry(id, date = NOW) {
    return { id, date, original: id, input: id, creator: { name: "t", uuid: "u", version: "0", hostname: "h" } };
}

function value(id, context, physical, node, identifier, payload, modifiedAt = NOW) {
    return made(makeValueEvent(fields(id, context, physical, node), identifier, payload, NOW, modifiedAt, "compute"));
}

function merge(id, context, physical, node, put, remove = [], modifiedAt = NOW) {
    return made(makeMergeEvent(fields(id, context, physical, node), { put, remove }, modifiedAt, "operation"));
}

function deletion(id, context, physical, node) {
    return made(makeDeleteEvent(fields(id, context, physical, node), "operation"));
}

/** @param {Array<object>} records */
function replicaOf(records) {
    const byWriter = new Map();
    for (const record of records) {
        const name = String(record.id.author.__value);
        if (!byWriter.has(name)) byWriter.set(name, []);
        byWriter.get(name).push(record);
    }
    return made(makeJournalReplica([...byWriter.entries()]));
}

/**
 * @param {Array<object>} records - The source's whole retained journal.
 * @param {*} [mergeOf]
 */
async function sourceOf(records, mergeOf = defaultMergeOf) {
    const journal = makeReplicaSource(replicaOf(records));
    const projection = made(await projectRetainedJournal({
        source: journal, localWriter: made(makeJournalAuthor(PEER)), currentInputKeysOfNode: () => [], mergeOf,
    }));
    return makeResetSource({ databaseVersion: "v1", graphSchemeString: "scheme", journal, projection });
}

/**
 * Reset a receiver retaining `records` to `source`.
 * @param {Array<object>} records
 * @param {*} source
 * @param {*} [mergeOf]
 */
async function resetReceiver(records, source, mergeOf = defaultMergeOf) {
    const receiver = makeReplicaSource(replicaOf(records));
    const localAuthor = made(makeJournalAuthor(LOCAL));
    const built = await buildRetainedReplayState({ source: receiver, localWriter: localAuthor, currentInputKeysOfNode: () => [], mergeOf });
    if ("error" in built) throw built.error;
    const heads = new Map();
    for (const record of records) {
        heads.set(String(record.id.author.__value), String(record.id.sequence.__value ?? record.id.sequence));
    }
    const ownHead = records.filter((record) => String(record.id.author.__value) === LOCAL).length;
    const result = await resetToSource({
        receiver,
        retainedState: built.state,
        source,
        localWriter: localAuthor,
        committed: {
            localWriter: localAuthor,
            writerHead: made(makeJournalSequence(String(ownHead))),
            committedFrontier: makeJournalFrontierFromText([...heads.entries()]),
            authorityHighWater: made(makeAuthorityTime(1000, "0")),
            allocatorWatermark: 0,
        },
        observedHighWater: made(makeAuthorityTime(1000, "0")),
        publicationInstant: INSTANT,
        currentInputKeysOfNode: () => [],
        receiverIdentity: new SnapshotIdentityClass("v1", "scheme"),
    });
    if (!("outcome" in result)) throw result.error;
    return result.outcome;
}

/**
 * @param {*} projection
 * @param {string} key
 */
function payloadOf(projection, key) {
    const occurrence = projection.occurrences.find((candidate) => candidate.nodeKeyString === key);
    return occurrence === undefined ? undefined : occurrence.payload;
}

/**
 * The receiver's journal after the reset, replayed by the oracle and by the
 * declarative model, must give the target's merge values.
 * @param {Array<object>} receiverRecords
 * @param {Array<object>} sourceRecords
 * @param {*} outcome
 */
async function replayedAfter(receiverRecords, sourceRecords, outcome) {
    const seen = new Set(receiverRecords.map((record) => journalRecordIdToString(record.id)));
    const records = [...receiverRecords];
    for (const record of [...sourceRecords, ...outcome.publication.records]) {
        if (!seen.has(journalRecordIdToString(record.id))) {
            seen.add(journalRecordIdToString(record.id));
            records.push(record);
        }
    }
    const oracle = made(await projectRetainedJournal({
        source: makeReplicaSource(replicaOf(records)), localWriter: made(makeJournalAuthor(LOCAL)), currentInputKeysOfNode: () => [],
    }));
    const declarative = declarativeProject(replicaOf(records), LOCAL, () => []);
    return { oracle, declarative };
}

/** The shared start: the peer creates both merge nodes and merges e1. */
function shared() {
    return [
        value(PEER + ":1", [], 100, ALL_EVENTS, "1-bbbbbbbbb", { type: "all_events", events: [] }),
        value(PEER + ":2", [[PEER, "1"]], 110, DELETED, "2-bbbbbbbbb", { type: "deleted_entries", ids: [] }),
        merge(PEER + ":3", [[PEER, "2"]], 120, ALL_EVENTS, [entry("e1")]),
    ];
}

describe("reset of a node with merge records but no merge rule", () => {
    const noRules = () => undefined;
    const created = () => value(PEER + ":1", [], 100, ALL_EVENTS, "1-bbbbbbbbb", { type: "all_events", events: [] });
    const merged = () => merge(PEER + ":2", [[PEER, "1"]], 120, ALL_EVENTS, [entry("e1")], [], LATER);

    test("authors nothing when the receiver already projects the source's occurrence", async () => {
        const records = [created(), merged()];
        const source = await sourceOf(records, noRules);
        const outcome = await resetReceiver(records, source, noRules);
        expect(outcome.publication.records.filter((record) => record.kind === "value")).toEqual([]);
        const occurrence = outcome.projection.occurrences.find((o) => o.nodeKeyString === KEY_ALL);
        expect(occurrence.modifiedAt).toBe(LATER);
        expect(occurrence.payload).toEqual({ type: "all_events", events: [] });
    });

    test("gives the receiver the source's modification time", async () => {
        const source = await sourceOf([created(), merged()], noRules);
        const outcome = await resetReceiver([created()], source, noRules);
        const occurrence = outcome.projection.occurrences.find((o) => o.nodeKeyString === KEY_ALL);
        expect(occurrence.modifiedAt).toBe(LATER);
        expect(occurrence.payload).toEqual({ type: "all_events", events: [] });
    });
});

describe("reset of merge nodes", () => {
    test("removes entries only the receiver held and adds the source's", async () => {
        const sourceRecords = [
            ...shared(),
            merge(PEER + ":4", [[PEER, "3"]], 200, ALL_EVENTS, [entry("e3", LATER)], [], LATER),
            merge(PEER + ":5", [[PEER, "4"]], 210, DELETED, ["e3"], [], LATER),
        ];
        const receiverRecords = [
            ...shared(),
            merge(LOCAL + ":1", [[PEER, "3"]], 300, ALL_EVENTS, [entry("e1", LATER), entry("local-only")]),
            merge(LOCAL + ":2", [[PEER, "3"], [LOCAL, "1"]], 310, DELETED, ["e1"]),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);

        const targetAll = payloadOf(source.projection ?? (await sourceProjection(sourceRecords)), KEY_ALL);
        expect(payloadOf(outcome.projection, KEY_ALL)).toEqual(targetAll);
        expect(payloadOf(outcome.projection, KEY_ALL).events.map((e) => [e.id, e.date])).toEqual([
            ["e1", NOW],
            ["e3", LATER],
        ]);
        expect(payloadOf(outcome.projection, KEY_DELETED)).toEqual({ type: "deleted_entries", ids: ["e3"] });

        const merges = outcome.publication.records.filter((record) => record.kind === "merge");
        expect(merges.every((record) => record.reason === "reset")).toBe(true);
        expect(merges.length).toBe(2);

        const { oracle, declarative } = await replayedAfter(receiverRecords, sourceRecords, outcome);
        expect(payloadOf(oracle, KEY_ALL)).toEqual(targetAll);
        expect(payloadOf(oracle, KEY_DELETED)).toEqual({ type: "deleted_entries", ids: ["e3"] });
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_ALL).payload).toEqual(targetAll);
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_DELETED).payload.ids).toEqual(["e3"]);
    });

    test("gives a receiver which created the node itself the source's occurrence and value", async () => {
        const sourceRecords = [
            ...shared(),
            merge(PEER + ":4", [[PEER, "3"]], 200, ALL_EVENTS, [entry("e2")]),
        ];
        const receiverRecords = [
            value(LOCAL + ":1", [], 50, ALL_EVENTS, "1-aaaaaaaaa", { type: "all_events", events: [] }),
            merge(LOCAL + ":2", [[LOCAL, "1"]], 60, ALL_EVENTS, [entry("mine")]),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);
        const occurrence = outcome.projection.occurrences.find((o) => o.nodeKeyString === KEY_ALL);
        expect(String(occurrence.nodeIdentifier)).toBe("1-bbbbbbbbb");
        expect(occurrence.payload.events.map((e) => e.id)).toEqual(["e1", "e2"]);
        const { oracle } = await replayedAfter(receiverRecords, sourceRecords, outcome);
        expect(payloadOf(oracle, KEY_ALL).events.map((e) => e.id)).toEqual(["e1", "e2"]);
    });

    test("keeps a source value held only in its occurrence's payload, as a database from before merge records holds it", async () => {
        const sourceRecords = [
            value(PEER + ":1", [], 100, ALL_EVENTS, "1-bbbbbbbbb", { type: "all_events", events: [entry("legacy")] }),
        ];
        const receiverRecords = [
            value(LOCAL + ":1", [], 50, ALL_EVENTS, "1-aaaaaaaaa", { type: "all_events", events: [] }),
            merge(LOCAL + ":2", [[LOCAL, "1"]], 60, ALL_EVENTS, [entry("mine")]),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);
        expect(payloadOf(outcome.projection, KEY_ALL).events.map((e) => e.id)).toEqual(["legacy"]);
        const { oracle, declarative } = await replayedAfter(receiverRecords, sourceRecords, outcome);
        expect(payloadOf(oracle, KEY_ALL).events.map((e) => e.id)).toEqual(["legacy"]);
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_ALL).payload.events.map((e) => e.id))
            .toEqual(["legacy"]);
    });

    test("authors the target occurrence over a receiver occurrence with greater authority, carrying the value as a merge", async () => {
        const sourceRecords = [
            value(PEER + ":1", [], 100, ALL_EVENTS, "1-bbbbbbbbb", { type: "all_events", events: [entry("legacy")] }),
        ];
        const receiverRecords = [
            value(LOCAL + ":1", [], 150, ALL_EVENTS, "1-aaaaaaaaa", { type: "all_events", events: [entry("mine")] }),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);
        const occurrence = outcome.projection.occurrences.find((o) => o.nodeKeyString === KEY_ALL);
        expect(String(occurrence.nodeIdentifier)).toBe("1-bbbbbbbbb");
        expect(occurrence.payload.events.map((e) => e.id)).toEqual(["legacy"]);
        const kinds = outcome.publication.records.map((record) => record.kind);
        expect(kinds).toEqual(expect.arrayContaining(["value", "merge"]));
        const { oracle, declarative } = await replayedAfter(receiverRecords, sourceRecords, outcome);
        expect(payloadOf(oracle, KEY_ALL).events.map((e) => e.id)).toEqual(["legacy"]);
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_ALL).payload.events.map((e) => e.id))
            .toEqual(["legacy"]);
    });

    test("can leave a head above every merge record while the merges decide the value, which a migration dropping the rule refuses to keep", async () => {
        // The receiver's own ValueEvent outranks the shared merge of e1, and its
        // identity differs from the source's. The reset gives the node the source's
        // identity with a ValueEvent holding the rule's value of no change, and authors
        // no merge, since the merges already make the source's value.
        const sourceRecords = shared();
        const receiverRecords = [
            ...shared(),
            value(LOCAL + ":1", [[PEER, "3"]], 130, ALL_EVENTS, "1-aaaaaaaaa", { type: "all_events", events: [] }),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);
        const authored = outcome.publication.records.filter((record) => nodeKeyToCanonicalString(record.node) === KEY_ALL);
        expect(authored.map((record) => [record.kind, record.payload])).toEqual([
            ["value", { type: "all_events", events: [] }],
        ]);
        const seen = new Set(receiverRecords.map((record) => journalRecordIdToString(record.id)));
        const all = [...receiverRecords, ...outcome.publication.records.filter((record) => !seen.has(journalRecordIdToString(record.id)))];
        /** @param {*} mergeOf */
        const replay = async (mergeOf) => made(await projectRetainedJournal({
            source: makeReplicaSource(replicaOf(all)), localWriter: made(makeJournalAuthor(LOCAL)), currentInputKeysOfNode: () => [], mergeOf,
        }));
        const ruled = payloadOf(await replay(defaultMergeOf), KEY_ALL);
        expect(ruled.events.map((e) => e.id)).toEqual(["e1"]);
        // Without the rule the node replays as its head's payload.
        expect(payloadOf(await replay(() => undefined), KEY_ALL)).toEqual({ type: "all_events", events: [] });
        // A migration whose target schema drops the rule and keeps the node, with the
        // value the rule made, is refused before cutover.
        await expect(mergeIntentsOf(makeReplicaSource(replicaOf(all)), {
            mergeOf: () => undefined, targets: [], preserved: async (key) => (key === KEY_ALL ? ruled : undefined),
        })).rejects.toThrow(/no merge rule/);
    });

    test("a merge node the source deleted is absent, and created again it does not revive the receiver's entries", async () => {
        const sourceRecords = [
            ...shared(),
            deletion(PEER + ":4", [[PEER, "3"]], 200, ALL_EVENTS),
        ];
        const receiverRecords = [
            ...shared(),
            merge(LOCAL + ":1", [[PEER, "3"]], 150, ALL_EVENTS, [entry("before-delete")]),
        ];
        const source = await sourceOf(sourceRecords);
        const outcome = await resetReceiver(receiverRecords, source);
        expect(payloadOf(outcome.projection, KEY_ALL)).toBeUndefined();

        // The receiver later creates the node again and merges one entry.
        const after = [...receiverRecords];
        const { oracle } = await replayedAfter(after, sourceRecords, outcome);
        expect(payloadOf(oracle, KEY_ALL)).toBeUndefined();
        const own = outcome.publication.records.filter((record) => String(record.id.author.__value) === LOCAL);
        const next = own.length + 2;
        const frontier = [[PEER, "4"], [LOCAL, String(next - 1)]];
        const recreated = value(LOCAL + ":" + next, frontier, 2000, ALL_EVENTS, "9-aaaaaaaaa", { type: "all_events", events: [] });
        const added = merge(LOCAL + ":" + (next + 1), [[PEER, "4"], [LOCAL, String(next)]], 2100, ALL_EVENTS, [entry("new")]);
        const records = [...receiverRecords, sourceRecords[3], ...outcome.publication.records, recreated, added];
        const replayed = made(await projectRetainedJournal({
            source: makeReplicaSource(replicaOf(records)), localWriter: made(makeJournalAuthor(LOCAL)), currentInputKeysOfNode: () => [],
        }));
        expect(payloadOf(replayed, KEY_ALL).events.map((e) => e.id)).toEqual(["new"]);
    });
});

/**
 * @param {Array<object>} records
 */
async function sourceProjection(records) {
    return made(await projectRetainedJournal({
        source: makeReplicaSource(replicaOf(records)), localWriter: made(makeJournalAuthor(PEER)), currentInputKeysOfNode: () => [],
    }));
}
