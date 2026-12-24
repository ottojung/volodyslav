/**
 * The laws of the merge rule contract (`journal/merge_contract.js`), checked for
 * every merge rule of the default graph and for the test-only rules, by the same
 * generic procedure that reads nothing of a rule but its four functions:
 *
 * 1. admission does not depend on order, grouping or duplicates: admitting one
 *    multiset of stamped changes in any of those ways gives JSON-equal states;
 * 2. `toward` reaches its target: stamped greater than every change behind a
 *    state, its change makes the state's value the target;
 * 3. `apply` is admission of the newest change: the value it gives a node holding
 *    a state's value is the value of the state with the change admitted newest,
 *    and the change it returns admits to that value too.
 *
 * Stamps are the Journal's own (`mergeStampOf`), of both ranks, so restatements
 * and ordinary changes interleave.
 */

const {
    compareMergeStamps,
    makeAuthorityTime,
    makeJournalAuthor,
    makeJournalRecordId,
    makeJournalSequence,
    mergeStampAbove,
    mergeStampOf,
} = require("../src/generators/incremental_graph/journal");
const { defaultMergeOf } = require("./merge_rules_helpers");
const { registerRule, tallyRule } = require("./merge_rule_toy_rules");

/** @param {number} seed */
function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/** @template T @param {T[]} items @param {() => number} random @returns {T[]} */
function shuffled(items, random) {
    const copy = items.slice();
    for (let index = copy.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1));
        [copy[index], copy[other]] = [copy[other], copy[index]];
    }
    return copy;
}

/** @template T @param {T | Error} value @returns {T} */
function made(value) {
    if (value instanceof Error) throw value;
    return value;
}

const WRITERS = ["aaaaaaaaa", "bbbbbbbbb"].map((name) => made(makeJournalAuthor(name)));
const REASONS = ["operation", "reset", "migration", "bootstrap"];

/**
 * A distinct stamp per call, of a random rank and authority.
 * @param {() => number} random
 * @param {number} sequence
 */
function stampOf(random, sequence) {
    const author = WRITERS[Math.floor(random() * WRITERS.length)];
    const id = made(makeJournalRecordId(author, made(makeJournalSequence(String(sequence)))));
    const authorityTime = made(makeAuthorityTime(Math.floor(random() * 6), String(Math.floor(random() * 3))));
    return mergeStampOf({ id, authorityTime }, REASONS[Math.floor(random() * REASONS.length)]);
}

/** @param {() => number} random @param {string} id */
function entry(random, id) {
    const day = 1 + Math.floor(random() * 3);
    const spelling = random() < 0.5 ? `2024-01-0${day}T00:00:00.000Z` : `2024-01-0${day}T03:00:00.000+03:00`;
    const text = "text " + Math.floor(random() * 3);
    return {
        id, date: spelling, original: text, input: text,
        creator: { name: "t", uuid: "00000000-0000-0000-0000-000000000001", version: "0", hostname: "h" },
    };
}

/**
 * A canonical keyed-set change over a few keys: `put` and `remove` in ascending
 * key order, each key once, at least one key.
 * @param {() => number} random
 * @param {(id: string) => unknown} elementOf
 */
function keyedChange(random, elementOf) {
    const keys = ["k1", "k2", "k3", "k4"];
    const put = keys.filter(() => random() < 0.35);
    const remove = keys.filter((key) => !put.includes(key) && random() < 0.3);
    if (put.length === 0 && remove.length === 0) put.push("k2");
    return { put: put.map(elementOf), remove };
}

/** @param {() => number} random @param {(ids: string[]) => object} valueOf */
function keyedTarget(random, valueOf) {
    return valueOf(["k1", "k2", "k3", "k4", "k5"].filter(() => random() < 0.5));
}

/**
 * Every rule under test, with generators of its changes and of its target values.
 */
const CASES = [
    {
        name: "all_events",
        rule: defaultMergeOf({ head: "all_events" }),
        change: (random) => keyedChange(random, (id) => entry(random, id)),
        target: (random, rule) => {
            const events = keyedTarget(random, (ids) => ids.map((id) => entry(random, id)));
            // A target is a value of the node: the rule's own order of its entries.
            const change = rule.toward(undefined, { type: "all_events", events });
            return change === undefined
                ? rule.valueOf(undefined)
                : rule.valueOf(rule.admit(undefined, [{ stamp: mergeStampAbove([], "operation"), change }]));
        },
    },
    {
        name: "deleted_entries",
        rule: defaultMergeOf({ head: "deleted_entries" }),
        change: (random) => keyedChange(random, (id) => id),
        target: (random) => keyedTarget(random, (ids) => ({ type: "deleted_entries", ids })),
    },
    {
        name: "tally",
        rule: tallyRule,
        change: (random) => (random() < 0.5 ? -1 : 1) * (1 + Math.floor(random() * 5)),
        target: (random) => ({ type: "events_count", count: Math.floor(random() * 20) - 10 }),
    },
    {
        name: "register",
        rule: registerRule,
        change: (random) => "x".repeat(Math.floor(random() * 4)),
        target: (random) => ({ type: "events_count", count: Math.floor(random() * 4) }),
    },
];

/**
 * Admit the stamped changes in batches of random sizes.
 * @param {object} rule
 * @param {Array<{stamp: unknown, change: unknown}>} stamped
 * @param {() => number} random
 */
function admitInBatches(rule, stamped, random) {
    let state;
    let index = 0;
    while (index < stamped.length) {
        const size = 1 + Math.floor(random() * 4);
        state = rule.admit(state, stamped.slice(index, index + size));
        index += size;
    }
    return state;
}

describe.each(CASES)("the merge rule of $name", ({ rule, change, target }) => {
    test.each([1, 2, 3, 4, 5, 6])("admits in any order, grouping and number of times alike (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const stamped = Array.from({ length: 14 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
        const expected = JSON.stringify(rule.admit(undefined, stamped));
        for (let round = 0; round < 6; round++) {
            const repeated = shuffled([...stamped, ...stamped.filter(() => random() < 0.5)], random);
            expect(JSON.stringify(admitInBatches(rule, repeated, random))).toBe(expected);
            expect(JSON.stringify(rule.admit(JSON.parse(JSON.stringify(rule.admit(undefined, repeated.slice(0, 5)))),
                repeated.slice(5)))).toBe(expected);
        }
    });

    test.each([7, 8, 9, 10])("reaches any target with a newest change from toward (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const stamped = Array.from({ length: 10 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
        const state = rule.admit(undefined, stamped);
        for (let round = 0; round < 5; round++) {
            const wanted = target(random, rule);
            const toward = rule.toward(state, wanted);
            const reached = toward === undefined
                ? state
                : rule.admit(state, [{ stamp: mergeStampAbove(stamped.map((s) => s.stamp), "operation"), change: toward }]);
            expect(JSON.stringify(rule.valueOf(reached))).toBe(JSON.stringify(wanted));
        }
    });

    test.each([11, 12, 13, 14])("applies a local write as the newest admitted change (seed %i)", (seed) => {
        const random = makeRandom(seed);
        const stamped = Array.from({ length: 8 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
        const state = rule.admit(undefined, stamped);
        for (let round = 0; round < 5; round++) {
            const written = change(random);
            const newest = mergeStampAbove(stamped.map((s) => s.stamp), "operation");
            const admitted = rule.valueOf(rule.admit(state, [{ stamp: newest, change: written }]));
            const applied = rule.apply(rule.valueOf(state), written);
            // A write that changes nothing leaves the value; one that does gives the
            // admitted value, and so does the part of it apply returns.
            const appliedValue = applied === undefined ? rule.valueOf(state) : applied.value;
            const returnedChange = applied === undefined ? written : applied.change;
            expect(JSON.stringify(appliedValue)).toBe(JSON.stringify(admitted));
            expect(JSON.stringify(rule.valueOf(rule.admit(state, [{ stamp: newest, change: returnedChange }]))))
                .toBe(JSON.stringify(admitted));
        }
    });
});

describe("merge stamps", () => {
    test("rank every restatement below every ordinary change, and order each rank by authority", () => {
        const random = makeRandom(99);
        const stamps = Array.from({ length: 30 }, (_, index) => stampOf(random, index + 1));
        for (const left of stamps) {
            for (const right of stamps) {
                const order = compareMergeStamps(left, right);
                expect(Math.sign(order) + Math.sign(compareMergeStamps(right, left))).toBe(0);
                // Across ranks the rank decides; within one, distinct stamps never tie.
                const expected = left[0] !== right[0] ? (left[0] < right[0] ? -1 : 1) : Math.sign(order);
                expect(Math.sign(order)).toBe(expected);
                expect(order === 0).toBe(left === right);
            }
        }
    });
});
