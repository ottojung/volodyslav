/**
 * Merge records of the default graph's merge nodes at the Journal level.
 *
 * `all_events` and `deleted_entries` are written as `MergeEvent`s, and their merge
 * rules are keyed sets: per key, the change with the greatest stamp wins. These
 * tests check:
 *
 * - the record layer: a merge record carries any plain JSON change and
 *   round-trips through the codec; replay refuses one with a change the rule does
 *   not accept;
 * - a node without a merge rule (one a later release removed, say): its merge
 *   records count for coverage and the modification time only, and replay agrees
 *   everywhere;
 * - the fold: any order of admission, with duplicates, gives the same value;
 * - replay: the streaming oracle, the declarative reference model and the
 *   retained replay state (built whole, and staged incrementally in shuffled
 *   batches) agree on the merged value, on edit-versus-edit and on
 *   delete-versus-restore between two writers;
 * - certificates: a dependent validated before another writer's merge is not
 *   fresh until a validation observes that merge;
 * - the base and the floor: the selected `ValueEvent`'s payload counts as a put
 *   of each of its elements at its authority, and a `DeleteEvent` ends the
 *   value, so a node deleted and created again does not revive the merges of
 *   its earlier life;
 * - the ranks: a legacy restatement (a bootstrap merge record, or the selected
 *   `ValueEvent`'s payload) ranks below every ordinary merge record (operation,
 *   reset or migration), so a
 *   device which upgrades late does not undo another device's later edits, and
 *   the fold stays order-independent with deletes in play.
 */

const {
    admitIntoFolds,
    encodeJournalRecord,
    isJournalProjectionError,
    makeDeleteEvent,
    mergeStateOf,
    restatedValue,
    makeAuthorityTime,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeJournalAuthor,
    makeMergeEvent,
    makeReplicaSource,
    makeValidateEvent,
    makeValidationBasisEntry,
    makeValueEvent,
    nodeKeyToCanonicalString,
    tryDecodeJournalRecord,
} = require("../src/generators/incremental_graph/journal");
const { defaultMergeOf, buildRetainedReplayStateFromRecords, deserializeRetainedReplayState, makeEmptyRetainedReplayState, projectRetainedJournal } = require("./merge_rules_helpers");
const {
    loadRetainedHeadRecords,
    projectRetainedReplay,
    serializeRetainedReplayState,
    stageRetainedRecords,
} = require("../src/generators/incremental_graph/journal_retained");
const { declarativeProject } = require("./oracle_declarative_reference");
const { fromISOString } = require("../src/datetime");

const ALL_EVENTS = { head: "all_events", args: [] };
const DELETED = { head: "deleted_entries", args: [] };
const DEPENDENT = { head: "events_count", args: [] };
const KEY_ALL = nodeKeyToCanonicalString(ALL_EVENTS);
const KEY_DELETED = nodeKeyToCanonicalString(DELETED);
const KEY_DEPENDENT = nodeKeyToCanonicalString(DEPENDENT);
const A = "aaaaaaaaa";
const B = "bbbbbbbbb";
const NOW = "2024-01-01T00:00:00.000Z";

/**
 * The value the node's merge rule makes of these records, admitted in their order,
 * with the fold's latest record.
 * @param {Array<object>} records
 * @param {{head: string, args: Array<unknown>}} node
 */
function foldOf(records, node) {
    const folds = new Map();
    for (const record of records) admitIntoFolds(folds, record, defaultMergeOf);
    const key = nodeKeyToCanonicalString(node);
    const fold = folds.get(key);
    const rule = defaultMergeOf(node);
    return { value: rule.valueOf(mergeStateOf(fold, rule, key)), latest: fold === undefined ? undefined : fold.latest };
}

/** @param {string} nodeKeyString */
function inputsOf(nodeKeyString) {
    return nodeKeyString === KEY_DEPENDENT ? [KEY_ALL] : [];
}

/**
 * @param {string} id
 * @param {string} date
 * @param {string} [text]
 */
function entry(id, date, text = "text " + id) {
    return {
        id,
        date,
        original: text,
        input: text,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "h" },
    };
}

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
 */
function base(id, context, physical, node) {
    return { id, context: makeJournalFrontierFromText(context), authorityTime: made(makeAuthorityTime(physical, "0")), node };
}

function merge(id, context, physical, node, put, remove = [], reason = "operation") {
    return made(makeMergeEvent(base(id, context, physical, node), { put, remove }, NOW, reason));
}

function value(id, context, physical, node, identifier, payload) {
    return made(makeValueEvent(base(id, context, physical, node), identifier, payload, NOW, NOW, "compute"));
}

function remove(id, context, physical, node) {
    return made(makeDeleteEvent(base(id, context, physical, node), "operation"));
}

function validate(id, context, physical, node, target, basis) {
    return made(makeValidateEvent(base(id, context, physical, node), target, basis, "compute"));
}

/**
 * Two writers. A creates `all_events` and a dependent validated against it, then
 * merges e1. B, which saw A's first four records, merges e2 and then a new version
 * of e1 with greater authority than A's merge of e1.
 */
function twoWriterJournal() {
    const a1 = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", { type: "all_events", events: [] });
    const a2 = validate(A + ":2", [[A, "1"]], 200, ALL_EVENTS, a1.id, []);
    const a3 = value(A + ":3", [[A, "2"]], 300, DEPENDENT, "2-abcdefghi", { type: "events_count", count: 0 });
    const a4 = validate(A + ":4", [[A, "3"]], 400, DEPENDENT, a3.id, [makeValidationBasisEntry(ALL_EVENTS, a1.id)]);
    const a5 = merge(A + ":5", [[A, "4"]], 500, ALL_EVENTS, [entry("e1", "2024-01-02T00:00:00.000Z", "first")]);
    const b1 = merge(B + ":1", [[A, "4"]], 450, ALL_EVENTS, [entry("e2", "2024-01-01T00:00:00.000Z")]);
    const b2 = merge(B + ":2", [[A, "4"], [B, "1"]], 600, ALL_EVENTS, [entry("e1", "2024-01-02T00:00:00.000Z", "edited")]);
    return { records: [a1, a2, a3, a4, a5, b1, b2], a1 };
}

/** @param {Array<object>} records */
function replicaOf(records) {
    const byWriter = new Map();
    for (const record of records) {
        const name = String(record.id.author.__value);
        if (!byWriter.has(name)) byWriter.set(name, { author: record.id.author, records: [] });
        byWriter.get(name).records.push(record);
    }
    return made(makeJournalReplica([...byWriter.values()].map((w) => [w.author, w.records])));
}

async function oracleOf(records, mergeOf = defaultMergeOf) {
    return made(await projectRetainedJournal({
        source: makeReplicaSource(replicaOf(records)),
        localWriter: made(makeJournalAuthor(A)),
        currentInputKeysOfNode: inputsOf,
        mergeOf,
    }));
}

/** @param {{occurrences: ReadonlyArray<object>}} projection */
function summaryOf(projection) {
    return projection.occurrences.map((occurrence) => ({
        node: occurrence.nodeKeyString,
        payload: occurrence.payload,
        modifiedAt: occurrence.modifiedAt,
        fresh: occurrence.fresh,
        validInputs: [...occurrence.validInputs].sort(),
    }));
}

/** @param {number} seed */
function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function shuffled(items, random) {
    const copy = items.slice();
    for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
}

describe("merge records", () => {
    test("round-trip through the canonical codec", () => {
        const record = merge(A + ":1", [], 100, ALL_EVENTS, [entry("e1", NOW)]);
        const decoded = made(tryDecodeJournalRecord(encodeJournalRecord(record)));
        expect(decoded.kind).toBe("merge");
        expect(encodeJournalRecord(decoded)).toBe(encodeJournalRecord(record));
    });

    test("carry any plain JSON change, and nothing else", () => {
        const fields = base(A + ":1", [], 100, DEPENDENT);
        expect(makeMergeEvent(fields, { anything: [1, "two", null] }, NOW, "operation")).not.toBeInstanceOf(Error);
        expect(makeMergeEvent(fields, null, NOW, "operation")).not.toBeInstanceOf(Error);
        expect(makeMergeEvent(fields, undefined, NOW, "operation")).toBeInstanceOf(Error);
        expect(makeMergeEvent(fields, { when: fromISOString(NOW) }, NOW, "operation")).toBeInstanceOf(Error);
        expect(makeMergeEvent(fields, { n: Infinity }, NOW, "operation")).toBeInstanceOf(Error);
    });

    test("are refused by replay for a change the node's rule does not accept", async () => {
        const created = value(A + ":1", [], 100, DELETED, "1-abcdefghi", { type: "deleted_entries", ids: [] });
        for (const change of [
            { put: [], remove: [] },
            { put: ["b", "a"], remove: [] },
            { put: ["a", "a"], remove: [] },
            { put: ["a"], remove: ["a"] },
            { put: [entry("e1", NOW)], remove: [] },
            { put: ["a"] },
        ]) {
            const merged = made(makeMergeEvent(base(A + ":2", [[A, "1"]], 200, DELETED), change, NOW, "operation"));
            const replayed = await projectRetainedJournal({
                source: makeReplicaSource(replicaOf([created, merged])),
                localWriter: made(makeJournalAuthor(A)),
                currentInputKeysOfNode: inputsOf,
            });
            expect(replayed).toBeInstanceOf(Error);
        }
        const accepted = merge(A + ":2", [[A, "1"]], 200, DELETED, ["a", "b"], ["c"]);
        expect(summaryOf(await oracleOf([created, accepted])).find((o) => o.node === KEY_DELETED).payload.ids).toEqual(["a", "b"]);
    });
});

describe("a merge node's selected ValueEvent with a payload its rule cannot restate", () => {
    test("is a projection error of replay and of the retained state, not a crash", async () => {
        const created = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", { type: "events_count", count: 0 });
        const merged = merge(A + ":2", [[A, "1"]], 200, ALL_EVENTS, [entry("e1", NOW)]);
        const replayed = await projectRetainedJournal({
            source: makeReplicaSource(replicaOf([created, merged])),
            localWriter: made(makeJournalAuthor(A)),
            currentInputKeysOfNode: inputsOf,
        });
        expect(isJournalProjectionError(replayed)).toBe(true);
        const built = await buildRetainedReplayStateFromRecords({
            records: [created, merged], localWriter: made(makeJournalAuthor(A)), currentInputKeysOfNode: inputsOf,
        });
        const projected = "error" in built ? built : projectRetainedReplay(built.state);
        expect("error" in projected && isJournalProjectionError(projected.error)).toBe(true);
    });
});

describe("the merge fold", () => {
    test.each([1, 2, 3, 4, 5])("does not depend on order or duplicates (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const keys = ["k1", "k2", "k3", "k4"];
        const records = [];
        for (let i = 1; i <= 12; i++) {
            const writer = random() < 0.5 ? A : B;
            const put = keys.filter(() => random() < 0.3);
            const remove = keys.filter((key) => !put.includes(key) && random() < 0.3);
            if (put.length === 0 && remove.length === 0) put.push("k1");
            records.push(merge(writer + ":" + i, [], Math.floor(random() * 5), DELETED, put, remove));
        }
        const expected = foldOf(records, DELETED).value;
        for (let round = 0; round < 5; round++) {
            const withDuplicates = shuffled([...records, ...records.filter(() => random() < 0.5)], random);
            expect(foldOf(withDuplicates, DELETED).value).toEqual(expected);
        }
    });

    test("orders entries by date first and id second", () => {
        const record = merge(A + ":1", [], 1, ALL_EVENTS, [
            entry("a", "2024-01-03T00:00:00+03:00"),
            entry("b", "2024-01-01T00:00:00.000Z"),
            entry("c", "2024-01-02T22:00:00.000Z"),
        ]);
        // a is 2024-01-02T21:00Z, so it sorts by its instant, not by its date text.
        expect(foldOf([record], ALL_EVENTS).value.events.map((e) => e.id)).toEqual(["b", "a", "c"]);
    });

    test("orders entries at one instant by id, whatever offset spells their dates", () => {
        // All three are 2024-01-02T00:00Z. By date text "+02:00" < "+05:00" < "Z",
        // which would order them c, a, b; the order is instant, then id.
        const rule = defaultMergeOf(ALL_EVENTS);
        const elements = [
            entry("a", "2024-01-02T05:00:00.000+05:00"),
            entry("b", "2024-01-02T00:00:00.000Z"),
            entry("c", "2024-01-02T02:00:00.000+02:00"),
        ];
        expect(foldOf([merge(A + ":1", [], 1, ALL_EVENTS, elements)], ALL_EVENTS).value.events.map((e) => e.id))
            .toEqual(["a", "b", "c"]);
        // A merge into the stored list puts each entry where a full sort does.
        let stored = rule.valueOf(undefined);
        for (const element of [elements[2], elements[0], elements[1]]) {
            stored = rule.apply(stored, { put: [element], remove: [] }).value;
        }
        expect(stored.events.map((e) => e.id)).toEqual(["a", "b", "c"]);
    });
});

describe("replay of merge records", () => {
    test("the oracle, the declarative model and the retained state agree", async () => {
        const { records } = twoWriterJournal();
        const oracle = summaryOf(await oracleOf(records));
        const all = oracle.find((occurrence) => occurrence.node === KEY_ALL);
        // e2 is dated before e1; e1 is B's edit, which has the greater authority.
        expect(all.payload.events.map((e) => [e.id, e.input])).toEqual([["e2", "text e2"], ["e1", "edited"]]);

        const declarative = declarativeProject(replicaOf(records), A, inputsOf);
        expect(declarative.occurrences.map((o) => ({
            node: o.nodeKeyString, payload: o.payload, modifiedAt: o.modifiedAt, fresh: o.fresh, validInputs: o.validInputs,
        }))).toEqual(oracle);

        const built = await buildRetainedReplayStateFromRecords({
            records, localWriter: made(makeJournalAuthor(A)), currentInputKeysOfNode: inputsOf,
        });
        if ("error" in built) throw built.error;
        const projected = projectRetainedReplay(built.state);
        if ("error" in projected) throw projected.error;
        expect(summaryOf(projected)).toEqual(oracle);

        const reread = made(deserializeRetainedReplayState(serializeRetainedReplayState(built.state), {
            localWriter: made(makeJournalAuthor(A)), currentInputKeysOfNode: inputsOf,
        }));
        expect(serializeRetainedReplayState(reread)).toEqual(serializeRetainedReplayState(built.state));
    });

    test.each([7, 8, 9])("an incrementally staged retained state agrees in any causally closed order (seed %i)", async (seed) => {
        const random = makeRandom(seed);
        const { records } = twoWriterJournal();
        const expected = summaryOf(await oracleOf(records));
        // The first four records are what every merge observed; the merges may then
        // arrive in any order, in any batches, some twice.
        const state = makeEmptyRetainedReplayState(made(makeJournalAuthor(A)), inputsOf);
        stageRetainedRecords(state, records.slice(0, 4));
        const first = projectRetainedReplay(state);
        if ("error" in first) throw first.error;
        const merges = shuffled([...records.slice(4), records[4]], random);
        while (merges.length > 0) {
            const batch = merges.splice(0, 1 + Math.floor(random() * 2));
            stageRetainedRecords(state, batch);
            const cut = projectRetainedReplay(state);
            if ("error" in cut) throw cut.error;
        }
        const projected = projectRetainedReplay(state);
        if ("error" in projected) throw projected.error;
        expect(summaryOf(projected)).toEqual(expected);
    });

    test("a dependent validated before a merge is stale until a validation observes it", async () => {
        const { records, a1 } = twoWriterJournal();
        const before = summaryOf(await oracleOf(records.slice(0, 4)));
        expect(before.find((o) => o.node === KEY_DEPENDENT).fresh).toBe(true);

        const after = summaryOf(await oracleOf(records));
        const stale = after.find((o) => o.node === KEY_DEPENDENT);
        expect(stale.fresh).toBe(false);
        expect(stale.validInputs).toEqual([]);

        // A validation which observed A's merge but not B's still is not proof.
        const partial = validate(A + ":6", [[A, "5"]], 700, DEPENDENT, A + ":3", [makeValidationBasisEntry(ALL_EVENTS, a1.id)]);
        expect(summaryOf(await oracleOf([...records, partial])).find((o) => o.node === KEY_DEPENDENT).fresh).toBe(false);

        const observing = validate(A + ":6", [[A, "5"], [B, "2"]], 700, DEPENDENT, A + ":3", [makeValidationBasisEntry(ALL_EVENTS, a1.id)]);
        const revalidated = summaryOf(await oracleOf([...records, observing]));
        expect(revalidated.find((o) => o.node === KEY_DEPENDENT).fresh).toBe(true);
        expect(declarativeProject(replicaOf([...records, observing]), A, inputsOf).occurrences
            .find((o) => o.nodeKeyString === KEY_DEPENDENT).fresh).toBe(true);
    });

    test("delete versus restore of one id: the newer change wins, other ids are kept", async () => {
        const created = value(A + ":1", [], 100, DELETED, "3-abcdefghi", { type: "deleted_entries", ids: [] });
        const deleteX = merge(A + ":2", [[A, "1"]], 200, DELETED, ["x"]);
        // Concurrently with A's later deletion of x and y, B restores x.
        const deleteXY = merge(A + ":3", [[A, "2"]], 400, DELETED, ["x", "y"]);
        const restoreX = merge(B + ":1", [[A, "2"]], 300, DELETED, [], ["x"]);
        const restoreLater = merge(B + ":1", [[A, "2"]], 500, DELETED, [], ["x"]);
        const ids = async (records) => (await oracleOf(records)).occurrences
            .find((o) => o.nodeKeyString === KEY_DELETED).payload.ids;
        expect(await ids([created, deleteX, deleteXY, restoreX])).toEqual(["x", "y"]);
        expect(await ids([created, deleteX, deleteXY, restoreLater])).toEqual(["y"]);
        const declarative = declarativeProject(replicaOf([created, deleteX, deleteXY, restoreLater]), A, inputsOf);
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_DELETED).payload.ids).toEqual(["y"]);
    });
});

/**
 * A's `all_events` holds e1 through a merge and e0 through its creating
 * occurrence's payload, as a database written before merge records did. A then
 * deletes the node and creates it again, and merges e3. B, which saw A's merge of
 * e1 but not the delete, merges e2 twice: once with less authority than the
 * delete, once with more.
 */
function deleteAndRecreateJournal() {
    const a1 = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", { type: "all_events", events: [entry("e0", NOW)] });
    const a2 = merge(A + ":2", [[A, "1"]], 200, ALL_EVENTS, [entry("e1", NOW)]);
    const a3 = remove(A + ":3", [[A, "2"]], 400, ALL_EVENTS);
    const a4 = value(A + ":4", [[A, "3"]], 500, ALL_EVENTS, "4-abcdefghi", { type: "all_events", events: [] });
    const a5 = merge(A + ":5", [[A, "4"]], 600, ALL_EVENTS, [entry("e3", NOW)]);
    const b1 = merge(B + ":1", [[A, "2"]], 300, ALL_EVENTS, [entry("e2", NOW, "below the delete")]);
    const b2 = merge(B + ":2", [[A, "2"], [B, "1"]], 700, ALL_EVENTS, [entry("e4", NOW, "above the delete")]);
    return { before: [a1, a2], records: [a1, a2, a3, a4, a5, b1, b2] };
}

/**
 * The retained state built whole, and staged record by record in an order which
 * keeps each writer's own order but interleaves the writers at random.
 * @param {Array<object>} records
 * @param {() => number} random
 */
async function retainedSummaries(records, random, mergeOf = defaultMergeOf) {
    const built = await buildRetainedReplayStateFromRecords({
        records, localWriter: made(makeJournalAuthor(A)), currentInputKeysOfNode: inputsOf, mergeOf,
    });
    if ("error" in built) throw built.error;
    const whole = projectRetainedReplay(built.state);
    if ("error" in whole) throw whole.error;
    const queues = [records.filter((r) => String(r.id.author.__value) === A), records.filter((r) => String(r.id.author.__value) === B)];
    const state = makeEmptyRetainedReplayState(made(makeJournalAuthor(A)), inputsOf, mergeOf);
    while (queues.some((queue) => queue.length > 0)) {
        const nonEmpty = queues.filter((queue) => queue.length > 0);
        const queue = nonEmpty[Math.floor(random() * nonEmpty.length)];
        stageRetainedRecords(state, [queue.shift()]);
        const cut = projectRetainedReplay(state);
        if ("error" in cut) throw cut.error;
    }
    const staged = projectRetainedReplay(state);
    if ("error" in staged) throw staged.error;
    const reread = made(deserializeRetainedReplayState(serializeRetainedReplayState(state), {
        localWriter: made(makeJournalAuthor(A)), currentInputKeysOfNode: inputsOf, mergeOf,
    }));
    const loaded = await loadRetainedHeadRecords(reread, makeReplicaSource(replicaOf(records)));
    if (loaded !== undefined) throw loaded;
    const rereadCut = projectRetainedReplay(reread);
    if ("error" in rereadCut) throw rereadCut.error;
    return { whole: summaryOf(whole), staged: summaryOf(staged), reread: summaryOf(rereadCut) };
}

describe("the base and the floor of a merge node", () => {
    test("the selected ValueEvent's payload is the base, and merges count on top of it", async () => {
        const { before } = deleteAndRecreateJournal();
        const projected = summaryOf(await oracleOf(before));
        expect(projected.find((o) => o.node === KEY_ALL).payload.events.map((e) => e.id)).toEqual(["e0", "e1"]);
        const declarative = declarativeProject(replicaOf(before), A, inputsOf);
        expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_ALL).payload)
            .toEqual(projected.find((o) => o.node === KEY_ALL).payload);
    });

    test("a merge with greater authority than the base decides its key", async () => {
        const a1 = value(A + ":1", [], 100, DELETED, "3-abcdefghi", { type: "deleted_entries", ids: ["x", "y"] });
        const restoreX = merge(A + ":2", [[A, "1"]], 200, DELETED, [], ["x"]);
        const ids = (await oracleOf([a1, restoreX])).occurrences.find((o) => o.nodeKeyString === KEY_DELETED).payload.ids;
        expect(ids).toEqual(["y"]);
        expect(declarativeProject(replicaOf([a1, restoreX]), A, inputsOf).occurrences
            .find((o) => o.nodeKeyString === KEY_DELETED).payload.ids).toEqual(["y"]);
    });

    test.each([11, 12, 13])("a delete ends the value; only merges above it count (seed %i)", async (seed) => {
        const { records } = deleteAndRecreateJournal();
        const oracle = summaryOf(await oracleOf(records));
        const all = oracle.find((occurrence) => occurrence.node === KEY_ALL);
        // e0 (the old base), e1 (A's merge before the delete) and e2 (B's merge with
        // less authority than the delete) do not come back; e3 and e4 count.
        expect(all.payload.events.map((e) => e.id)).toEqual(["e3", "e4"]);

        const declarative = declarativeProject(replicaOf(records), A, inputsOf);
        expect(declarative.occurrences.map((o) => ({
            node: o.nodeKeyString, payload: o.payload, modifiedAt: o.modifiedAt, fresh: o.fresh, validInputs: o.validInputs,
        }))).toEqual(oracle);

        const retained = await retainedSummaries(records, makeRandom(seed));
        expect(retained.whole).toEqual(oracle);
        expect(retained.staged).toEqual(oracle);
        expect(retained.reread).toEqual(oracle);
    });

    test.each([21, 22, 23])("folding merges and deletes does not depend on order or duplicates (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const keys = ["k1", "k2", "k3"];
        const records = [];
        for (let i = 1; i <= 14; i++) {
            const writer = random() < 0.5 ? A : B;
            const physical = Math.floor(random() * 8);
            if (random() < 0.2) {
                records.push(remove(writer + ":" + i, [], physical, DELETED));
                continue;
            }
            const put = keys.filter(() => random() < 0.4);
            const removed = keys.filter((key) => !put.includes(key) && random() < 0.3);
            if (put.length === 0 && removed.length === 0) put.push("k1");
            records.push(merge(writer + ":" + i, [], physical, DELETED, put, removed));
        }
        const expected = foldOf(records, DELETED);
        for (let round = 0; round < 5; round++) {
            const withDuplicates = shuffled([...records, ...records.filter(() => random() < 0.5)], random);
            expect(foldOf(withDuplicates, DELETED)).toEqual(expected);
        }
    });
});

/**
 * `deleteAndRecreateJournal`'s shape, with a dependent validated against the
 * recreated node before the merges which follow it, and a distinct modification
 * time per merge record.
 */
function unruledJournal() {
    const at = (/** @type {number} */ minute) => "2024-01-01T00:" + String(minute).padStart(2, "0") + ":00.000Z";
    const mergeAt = (id, context, physical, put, minute) =>
        made(makeMergeEvent(base(id, context, physical, ALL_EVENTS), { put, remove: [] }, at(minute), "operation"));
    const a1 = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", { type: "all_events", events: [entry("e0", NOW)] });
    const a2 = mergeAt(A + ":2", [[A, "1"]], 200, [entry("e1", NOW)], 2);
    const a3 = remove(A + ":3", [[A, "2"]], 400, ALL_EVENTS);
    const a4 = value(A + ":4", [[A, "3"]], 500, ALL_EVENTS, "4-abcdefghi", { type: "all_events", events: [] });
    const a5 = value(A + ":5", [[A, "4"]], 510, DEPENDENT, "2-abcdefghi", { type: "events_count", count: 0 });
    const a6 = validate(A + ":6", [[A, "5"]], 520, DEPENDENT, A + ":5", [makeValidationBasisEntry(ALL_EVENTS, a4.id)]);
    const a7 = mergeAt(A + ":7", [[A, "6"]], 600, [entry("e3", NOW)], 7);
    const b1 = mergeAt(B + ":1", [[A, "2"]], 300, [entry("e2", NOW)], 30);
    const b2 = mergeAt(B + ":2", [[A, "2"], [B, "1"]], 700, [entry("e4", NOW)], 9);
    return [a1, a2, a3, a4, a5, a6, a7, b1, b2];
}

describe("merge records of a node without a merge rule", () => {
    // A later release which removes a merge node's family, renames it or drops its
    // rule still carries the node's merge records; its replay must not refuse them.
    const noRules = () => undefined;

    test.each([31, 32, 33])("count for coverage and the modification time only, everywhere alike (seed %i)", async (seed) => {
        const records = unruledJournal();
        const oracle = summaryOf(await oracleOf(records, noRules));
        const all = oracle.find((occurrence) => occurrence.node === KEY_ALL);
        // The selected ValueEvent's payload, untouched by any change; the time of the
        // greatest-authority merge record above it (B's e4, minute 9), not that of
        // B's e2 (minute 30), which the delete outranks.
        expect(all.payload).toEqual({ type: "all_events", events: [] });
        expect(all.modifiedAt).toBe("2024-01-01T00:09:00.000Z");
        // The dependent did not observe the merges after its validation.
        expect(oracle.find((occurrence) => occurrence.node === KEY_DEPENDENT).fresh).toBe(false);

        const declarative = declarativeProject(replicaOf(records), A, inputsOf, noRules);
        expect(declarative.occurrences.map((o) => ({
            node: o.nodeKeyString, payload: o.payload, modifiedAt: o.modifiedAt, fresh: o.fresh, validInputs: o.validInputs,
        }))).toEqual(oracle);

        const retained = await retainedSummaries(records, makeRandom(seed), noRules);
        expect(retained.whole).toEqual(oracle);
        expect(retained.staged).toEqual(oracle);
        expect(retained.reread).toEqual(oracle);

        // With the rule, the same records still give the merged value.
        const ruled = summaryOf(await oracleOf(records)).find((occurrence) => occurrence.node === KEY_ALL);
        expect(ruled.payload.events.map((e) => e.id)).toEqual(["e3", "e4"]);
        expect(ruled.modifiedAt).toBe("2024-01-01T00:09:00.000Z");
    });

    test("a node whose only history is merge records below its delete replays as absent", async () => {
        const records = unruledJournal().slice(0, 3).concat([unruledJournal()[7]]);
        const oracle = summaryOf(await oracleOf(records, noRules));
        expect(oracle.find((occurrence) => occurrence.node === KEY_ALL)).toBeUndefined();
        const retained = await retainedSummaries(records, makeRandom(41), noRules);
        expect(retained.whole).toEqual(oracle);
        expect(retained.reread).toEqual(oracle);
    });
});

describe("a whole payload holding one key twice", () => {
    test("counts the later element, alone and under a bootstrap restatement", async () => {
        const rule = defaultMergeOf(ALL_EVENTS);
        const payload = { type: "all_events", events: [entry("e1", NOW, "first"), entry("e2", NOW), entry("e1", NOW, "later")] };
        const head = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", payload);
        // What canonical bootstrap's Pass C1m authors for that payload.
        const restated = made(makeMergeEvent(
            base(A + ":2", [[A, "1"]], 200, ALL_EVENTS), rule.toward(undefined, payload), NOW, "bootstrap"
        ));
        for (const records of [[head], [head, restated]]) {
            const oracle = summaryOf(await oracleOf(records));
            const all = oracle.find((o) => o.node === KEY_ALL);
            expect(all.payload.events.map((e) => [e.id, e.input])).toEqual([["e1", "later"], ["e2", "text e2"]]);
            expect(all.payload).toEqual(restatedValue(rule, payload));
            const declarative = declarativeProject(replicaOf(records), A, inputsOf);
            expect(declarative.occurrences.find((o) => o.nodeKeyString === KEY_ALL).payload).toEqual(all.payload);
            const retained = await retainedSummaries(records, makeRandom(51));
            expect(retained.whole).toEqual(oracle);
            expect(retained.reread).toEqual(oracle);
        }
    });
});

describe("the ranks of merge records", () => {
    test("a legacy restatement with greater authority does not undo an ordinary change", async () => {
        // A upgraded first (its restatement a2), then edited e1 and restored x.
        // B upgraded an hour later and restated its old e1 and its deletion of x.
        const a1 = value(A + ":1", [], 100, ALL_EVENTS, "1-abcdefghi", { type: "all_events", events: [entry("e1", NOW, "old")] });
        const a2 = merge(A + ":2", [[A, "1"]], 200, ALL_EVENTS, [entry("e1", NOW, "old")], [], "bootstrap");
        const a3 = merge(A + ":3", [[A, "2"]], 300, ALL_EVENTS, [entry("e1", NOW, "edited")]);
        const a4 = value(A + ":4", [[A, "3"]], 310, DELETED, "3-abcdefghi", { type: "deleted_entries", ids: ["x"] });
        const a5 = merge(A + ":5", [[A, "4"]], 320, DELETED, ["x"], [], "bootstrap");
        const a6 = merge(A + ":6", [[A, "5"]], 330, DELETED, [], ["x"]);
        const b1 = merge(B + ":1", [], 1000, ALL_EVENTS, [entry("e1", NOW, "old"), entry("e2", NOW)], [], "bootstrap");
        const b2 = merge(B + ":2", [[B, "1"]], 1100, DELETED, ["x", "y"], [], "bootstrap");
        const records = [a1, a2, a3, a4, a5, a6, b1, b2];

        const oracle = summaryOf(await oracleOf(records));
        const all = oracle.find((o) => o.node === KEY_ALL);
        expect(all.payload.events.map((e) => [e.id, e.input])).toEqual([["e1", "edited"], ["e2", "text e2"]]);
        expect(oracle.find((o) => o.node === KEY_DELETED).payload.ids).toEqual(["y"]);

        const declarative = declarativeProject(replicaOf(records), A, inputsOf);
        expect(declarative.occurrences.map((o) => ({
            node: o.nodeKeyString, payload: o.payload, modifiedAt: o.modifiedAt, fresh: o.fresh, validInputs: o.validInputs,
        }))).toEqual(oracle);
        for (const seed of [31, 32, 33]) {
            const retained = await retainedSummaries(records, makeRandom(seed));
            expect(retained.whole).toEqual(oracle);
            expect(retained.staged).toEqual(oracle);
            expect(retained.reread).toEqual(oracle);
        }
    });

    test("the payload of the selected ValueEvent is a legacy restatement", async () => {
        // An ordinary restore with less authority than a whole-list ValueEvent still
        // decides its key; a legacy merge with less authority does not.
        const restore = merge(A + ":1", [], 100, DELETED, [], ["x"]);
        const restated = merge(A + ":2", [[A, "1"]], 150, DELETED, ["z"], [], "bootstrap");
        const head = value(A + ":3", [[A, "2"]], 200, DELETED, "3-abcdefghi", { type: "deleted_entries", ids: ["x", "y"] });
        const records = [restore, restated, head];
        const ids = (await oracleOf(records)).occurrences.find((o) => o.nodeKeyString === KEY_DELETED).payload.ids;
        expect(ids).toEqual(["y", "z"]);
        expect(declarativeProject(replicaOf(records), A, inputsOf).occurrences
            .find((o) => o.nodeKeyString === KEY_DELETED).payload.ids).toEqual(["y", "z"]);
    });

    test.each([41, 42, 43, 44])("folding both ranks with deletes does not depend on order or duplicates (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const keys = ["k1", "k2", "k3"];
        const reasons = ["operation", "reset", "migration", "bootstrap"];
        const records = [];
        for (let i = 1; i <= 20; i++) {
            const writer = random() < 0.5 ? A : B;
            const physical = Math.floor(random() * 8);
            if (random() < 0.1) {
                records.push(remove(writer + ":" + i, [], physical, DELETED));
                continue;
            }
            const put = keys.filter(() => random() < 0.4);
            const removed = keys.filter((key) => !put.includes(key) && random() < 0.3);
            if (put.length === 0 && removed.length === 0) put.push("k1");
            const reason = reasons[Math.floor(random() * reasons.length)];
            records.push(merge(writer + ":" + i, [], physical, DELETED, put, removed, reason));
        }
        const expected = foldOf(records, DELETED);
        // The literal definition: among merges above every delete, per key the
        // greatest by rank first and authority second.
        const live = records.filter((r) => r.kind === "merge" && records
            .filter((d) => d.kind === "delete").every((d) => authorityOf(r) > authorityOf(d)));
        const rankOf = (r) => (r.reason === "bootstrap" ? 0 : 1);
        const literal = [];
        for (const key of keys) {
            let winner;
            for (const r of live) {
                if (!r.change.put.includes(key) && !r.change.remove.includes(key)) continue;
                if (winner === undefined || rankOf(r) > rankOf(winner) ||
                    (rankOf(r) === rankOf(winner) && authorityOf(r) > authorityOf(winner))) winner = r;
            }
            if (winner !== undefined && winner.change.put.includes(key)) literal.push(key);
        }
        expect(expected.value.ids).toEqual(literal);
        for (let round = 0; round < 5; round++) {
            const withDuplicates = shuffled([...records, ...records.filter(() => random() < 0.5)], random);
            expect(foldOf(withDuplicates, DELETED)).toEqual(expected);
        }
    });
});

/**
 * A number which orders records as `authorityCompare` does for these tests, whose
 * records differ in physical time or in writer and sequence.
 * @param {object} record
 */
function authorityOf(record) {
    const writer = String(record.id.author.__value) === A ? 0 : 1;
    return record.authorityTime.physical * 1e6 + writer * 1e5 + Number(record.id.sequence.__value);
}
