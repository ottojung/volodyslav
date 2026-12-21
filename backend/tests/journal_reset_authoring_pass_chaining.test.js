"use strict";

/**
 * Reset authoring across chained passes.
 *
 * `resetToSource` allocates each pass's records with `finalizeResetRecords` and
 * threads the writer state each pass returns into the next pass. A later pass
 * therefore starts from a committed state which already carries an earlier
 * pass's own-writer range. These cases pin what every pass must return,
 * including a pass which authors nothing:
 *
 * - a committed state whose own-writer frontier coordinate is its writer head,
 *   which `deserializeWriterState` accepts (issue #1727: an empty later pass used
 *   to pair the advanced head with the observed frontier alone, which omits it);
 * - an authority high-water which never moves back, and authority which a later
 *   pass allocates strictly above every earlier pass's record
 *   (`incremental-graph-journal-types.md` §Ordinary authority allocation).
 */

const {
    compareAuthorityTime,
    compareJournalSequence,
    journalSequenceAtFrontier,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalFrontierFromText,
    makeJournalSequence,
} = require("../src/generators/incremental_graph/journal");
const { finalizeResetRecords } = require("../src/generators/incremental_graph/journal_reset/authoring");
const {
    deserializeWriterState,
    serializeWriterState,
} = require("../src/generators/incremental_graph/journal_store");

const LOCAL = "aaaaaaaaa";
const FOREIGN = "bbbbbbbbb";
const INSTANT = 1500;

/**
 * @template T
 * @param {T | Error} value
 * @returns {T}
 */
function ok(value) {
    if (value instanceof Error) {
        throw value;
    }
    return value;
}

/** @param {string} digits */
function seq(digits) {
    return ok(makeJournalSequence(digits));
}

/**
 * @param {number} physical
 * @param {string} logical
 */
function authority(physical, logical) {
    return ok(makeAuthorityTime(physical, logical));
}

/** @param {Array<[string, string]>} entries */
function frontier(entries) {
    return ok(makeJournalFrontierFromText(entries));
}

/**
 * The receiver's committed state before reset: two own records, high-water 1000.
 * @returns {import("../src/generators/incremental_graph/journal").CommittedWriterState}
 */
function receiverCommitted() {
    return {
        localWriter: ok(makeJournalAuthor(LOCAL)),
        writerHead: seq("2"),
        committedFrontier: frontier([[LOCAL, "2"]]),
        authorityHighWater: authority(1000, "0"),
        allocatorWatermark: 0,
    };
}

/** The observed J0 frontier: the receiver's two records and five foreign ones. */
const OBSERVED_FRONTIER = frontier([[LOCAL, "2"], [FOREIGN, "5"]]);
/** The observed high-water, above the publication instant. */
const OBSERVED_HIGH_WATER = authority(2000, "3");

/**
 * @param {number} index
 * @returns {import("../src/generators/incremental_graph/journal_reset/authoring").ResetRequest}
 */
function deleteRequest(index) {
    return { kind: "delete", node: { head: "event", args: [{ id: index }] } };
}

/**
 * One pass, chained from `committed`, as `resetToSource` runs it.
 * @param {import("../src/generators/incremental_graph/journal").CommittedWriterState} committed
 * @param {ReadonlyArray<import("../src/generators/incremental_graph/journal_reset/authoring").ResetRequest>} requests
 */
function pass(committed, requests) {
    const result = finalizeResetRecords({
        committed,
        observedFrontier: OBSERVED_FRONTIER,
        observedHighWater: OBSERVED_HIGH_WATER,
        publicationInstant: INSTANT,
        requests,
    });
    if ("error" in result) {
        throw result.error;
    }
    return result;
}

/**
 * The state survives the persisted round trip every later read performs.
 * @param {import("../src/generators/incremental_graph/journal").CommittedWriterState} state
 */
function expectReadable(state) {
    const decoded = deserializeWriterState(
        JSON.parse(JSON.stringify(serializeWriterState(state))),
        LOCAL
    );
    expect(decoded).not.toBeInstanceOf(Error);
    expect(
        compareJournalSequence(journalSequenceAtFrontier(state.committedFrontier, state.localWriter), state.writerHead)
    ).toBe(0);
}

describe("reset authoring chained across passes", () => {
    test("an empty pass after an authoring pass keeps the advanced, readable state", () => {
        const first = pass(receiverCommitted(), [deleteRequest(1), deleteRequest(2)]);
        expect(first.records).toHaveLength(2);
        expectReadable(first.writerState);

        const second = pass(first.writerState, []);
        expect(second.records).toHaveLength(0);
        expectReadable(second.writerState);
        expect(compareJournalSequence(second.writerState.writerHead, seq("4"))).toBe(0);
        expect(
            compareJournalSequence(journalSequenceAtFrontier(second.writerState.committedFrontier, second.writerState.localWriter), seq("4"))
        ).toBe(0);
        expect(
            compareAuthorityTime(second.writerState.authorityHighWater, first.writerState.authorityHighWater)
        ).toBe(0);
        expect(serializeWriterState(second.writerState)).toEqual(serializeWriterState(first.writerState));
    });

    test("a later authoring pass continues the range and allocates authority above the earlier pass", () => {
        const first = pass(receiverCommitted(), [deleteRequest(1)]);
        const second = pass(first.writerState, [deleteRequest(2)]);
        const [earlier] = first.records;
        const [later] = second.records;
        if (earlier === undefined || later === undefined) {
            throw new Error("each pass must author its one record");
        }
        expect(compareJournalSequence(later.id.sequence, seq("4"))).toBe(0);
        expect(compareJournalSequence(journalSequenceAtFrontier(later.context, later.id.author), seq("3"))).toBe(0);
        expect(compareJournalSequence(journalSequenceAtFrontier(later.context, ok(makeJournalAuthor(FOREIGN))), seq("5"))).toBe(0);
        expect(compareAuthorityTime(later.authorityTime, earlier.authorityTime)).toBeGreaterThan(0);
        expectReadable(second.writerState);
        expect(
            compareAuthorityTime(second.writerState.authorityHighWater, later.authorityTime)
        ).toBe(0);
    });

    test("an empty first pass adopts the observed frontier and the greater high-water", () => {
        const only = pass(receiverCommitted(), []);
        expect(only.records).toHaveLength(0);
        expectReadable(only.writerState);
        expect(compareJournalSequence(only.writerState.writerHead, seq("2"))).toBe(0);
        expect(
            compareJournalSequence(journalSequenceAtFrontier(only.writerState.committedFrontier, ok(makeJournalAuthor(FOREIGN))), seq("5"))
        ).toBe(0);
        expect(compareAuthorityTime(only.writerState.authorityHighWater, OBSERVED_HIGH_WATER)).toBe(0);
    });

    test("a committed high-water above the observed one is never moved back", () => {
        const committed = { ...receiverCommitted(), authorityHighWater: authority(3000, "0") };
        const empty = pass(committed, []);
        expect(compareAuthorityTime(empty.writerState.authorityHighWater, authority(3000, "0"))).toBe(0);
        const authored = pass(committed, [deleteRequest(1)]);
        const [record] = authored.records;
        if (record === undefined) {
            throw new Error("the pass must author its one record");
        }
        expect(compareAuthorityTime(record.authorityTime, authority(3000, "0"))).toBeGreaterThan(0);
    });

    test("a committed head the observed frontier disagrees with is refused, not saved", () => {
        const result = finalizeResetRecords({
            committed: receiverCommitted(),
            observedFrontier: frontier([[LOCAL, "3"], [FOREIGN, "5"]]),
            observedHighWater: OBSERVED_HIGH_WATER,
            publicationInstant: INSTANT,
            requests: [],
        });
        expect("error" in result).toBe(true);
    });
});
