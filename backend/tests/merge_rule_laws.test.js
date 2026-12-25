/**
 * The laws of the merge rule contract (`journal/merge_contract.js`), checked for
 * every merge rule of the default graph and for the test-only rules, by the same
 * generic procedure that reads nothing of a rule but its four functions:
 *
 * 1. admission does not depend on order, grouping or duplicates: admitting one
 *    multiset of stamped changes in any of those ways gives JSON-equal states;
 * 2. `toward` reaches its target: stamped greater than every change behind a
 *    state, its change makes the state's value the target, and toward the
 *    state's own value it gives no change;
 * 3. `apply` is admission of the newest change: the value it gives a node holding
 *    a state's value is the value of the state with the change admitted newest,
 *    and the change it returns admits to that value too;
 * 4. stamps are read only through their order: renaming every stamp to another
 *    one in the same merge order changes neither the value nor `toward`, now or
 *    after further changes;
 * 5. whether admission refuses a change depends on that change alone: a batch
 *    holding a refused change is refused whatever the state and however the
 *    changes are batched, and one without is not;
 * 6. `valueOf` and `toward` are deterministic as JSON: a state and its JSON
 *    round trip give one value and one change, as one JSON text.
 *
 * Stamps are the Journal's own (`mergeStampOf`), of both ranks, so restatements
 * and ordinary changes interleave.
 */

const {
    compareMergeStamps,
    isPlainJson,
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
        refused: (random) => ({ put: [entry(random, "k2"), entry(random, "k1")], remove: [] }),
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
        refused: (random) => (random() < 0.5 ? { put: ["k2", "k1"], remove: [] } : { put: [], remove: [] }),
        target: (random) => keyedTarget(random, (ids) => ({ type: "deleted_entries", ids })),
    },
    {
        name: "tally",
        rule: tallyRule,
        change: (random) => (random() < 0.5 ? -1 : 1) * (1 + Math.floor(random() * 5)),
        refused: (random) => (random() < 0.5 ? 0 : "five"),
        target: (random) => ({ type: "events_count", count: Math.floor(random() * 20) - 10 }),
    },
    {
        name: "register",
        rule: registerRule,
        change: (random) => "x".repeat(Math.floor(random() * 4)),
        refused: (random) => Math.floor(random() * 4),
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

/**
 * Every stamp of `stamped` renamed to another stamp in the same merge order: other
 * authority times and another writer, the rank kept.
 * @param {Array<{stamp: any, change: unknown}>} stamped
 */
function renamed(stamped) {
    const order = stamped.map((s) => s.stamp).sort(compareMergeStamps);
    const writer = made(makeJournalAuthor("ccccccccc"));
    const renaming = new Map(order.map((stamp, index) => [JSON.stringify(stamp), mergeStampOf({
        id: made(makeJournalRecordId(writer, made(makeJournalSequence(String(index + 1))))),
        authorityTime: made(makeAuthorityTime(1000 + 7 * index, String(index % 3))),
    }, stamp[0] === 0 ? "bootstrap" : "operation")]));
    return stamped.map((s) => ({ stamp: renaming.get(JSON.stringify(s.stamp)), change: s.change }));
}

/**
 * Does admitting `batches` in turn throw?
 * @param {object} rule
 * @param {unknown} state
 * @param {Array<Array<{stamp: unknown, change: unknown}>>} batches
 */
function refuses(rule, state, batches) {
    try {
        let current = state;
        for (const batch of batches) current = rule.admit(current, batch);
        return false;
    } catch {
        return true;
    }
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

    test.each([15, 16, 17, 18])("gives no change toward the value a state already has (seed %i)", (seed) => {
        const random = makeRandom(seed);
        expect(rule.toward(undefined, rule.valueOf(undefined))).toBeUndefined();
        const stamped = Array.from({ length: 10 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
        for (let length = 1; length <= stamped.length; length++) {
            const state = rule.admit(undefined, stamped.slice(0, length));
            expect(rule.toward(state, rule.valueOf(state))).toBeUndefined();
            // A JSON-equal value, not the very object `valueOf` returned, too.
            expect(rule.toward(state, JSON.parse(JSON.stringify(rule.valueOf(state))))).toBeUndefined();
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

/**
 * Law 4 for one seed: throws (an expectation failure) when the rule's value or
 * `toward` changes under a renaming of the stamps which keeps their order.
 * @param {*} rule @param {*} change @param {*} target @param {number} seed
 */
function checkStampOrderOnly(rule, change, target, seed) {
    const random = makeRandom(seed);
    const stamped = Array.from({ length: 12 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
    const other = renamed(stamped);
    const first = admitInBatches(rule, stamped.slice(0, 8), random);
    const firstRenamed = admitInBatches(rule, other.slice(0, 8), random);
    expect(JSON.stringify(rule.valueOf(firstRenamed))).toBe(JSON.stringify(rule.valueOf(first)));
    for (let round = 0; round < 4; round++) {
        const wanted = target(random, rule);
        expect(JSON.stringify(rule.toward(firstRenamed, wanted))).toBe(JSON.stringify(rule.toward(first, wanted)));
    }
    const then = rule.admit(first, stamped.slice(8));
    const thenRenamed = rule.admit(firstRenamed, other.slice(8));
    expect(JSON.stringify(rule.valueOf(thenRenamed))).toBe(JSON.stringify(rule.valueOf(then)));
    const wanted = target(random, rule);
    expect(JSON.stringify(rule.toward(thenRenamed, wanted))).toBe(JSON.stringify(rule.toward(then, wanted)));
}

/**
 * Law 5 for one seed: a refused change among accepted ones is refused in every
 * batching and from any state, and the accepted ones alone are not.
 * @param {*} rule @param {*} change @param {*} refused @param {number} seed
 */
function checkRefusalOfTheChangeAlone(rule, change, refused, seed) {
    const random = makeRandom(seed);
    const stamped = Array.from({ length: 10 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
    const bad = { stamp: stampOf(random, 11), change: refused(random) };
    for (let round = 0; round < 6; round++) {
        const order = shuffled([...stamped, bad], random);
        const cut = Math.floor(random() * order.length);
        const state = rule.admit(undefined, order.slice(0, cut).filter((s) => s !== bad));
        /** @type {Array<Array<{stamp: unknown, change: unknown}>>} */
        const batches = [];
        let index = 0;
        while (index < order.length) {
            const size = 1 + Math.floor(random() * 4);
            batches.push(order.slice(index, index + size));
            index += size;
        }
        expect(refuses(rule, undefined, batches)).toBe(true);
        expect(refuses(rule, state, [[bad]])).toBe(true);
        expect(refuses(rule, state, batches.map((batch) => batch.filter((s) => s !== bad)))).toBe(false);
    }
}

/**
 * Law 6 for one seed: a state and its JSON round trip give one value and one
 * `toward` change as JSON text, and the value is plain JSON.
 * @param {*} rule @param {*} change @param {*} target @param {number} seed
 */
function checkJsonDeterminism(rule, change, target, seed) {
    const random = makeRandom(seed);
    const stamped = Array.from({ length: 10 }, (_, index) => ({ stamp: stampOf(random, index + 1), change: change(random) }));
    for (const state of [undefined, rule.admit(undefined, stamped.slice(0, 1)), admitInBatches(rule, stamped, random)]) {
        const copy = state === undefined ? undefined : JSON.parse(JSON.stringify(state));
        expect(isPlainJson(rule.valueOf(state))).toBe(true);
        expect(JSON.stringify(rule.valueOf(copy))).toBe(JSON.stringify(rule.valueOf(state)));
        for (let round = 0; round < 3; round++) {
            const wanted = target(random, rule);
            expect(JSON.stringify(rule.toward(copy, wanted))).toBe(JSON.stringify(rule.toward(state, wanted)));
        }
    }
}

describe.each(CASES)("the merge rule of $name, further", ({ rule, change, refused, target }) => {
    test.each([21, 22, 23, 24])("reads stamps only through their order (seed %i)", (seed) => {
        expect(() => checkStampOrderOnly(rule, change, target, seed)).not.toThrow();
    });

    test.each([31, 32, 33, 34])("refuses a change whatever the state and the batching (seed %i)", (seed) => {
        expect(() => checkRefusalOfTheChangeAlone(rule, change, refused, seed)).not.toThrow();
    });

    test.each([41, 42, 43])("gives one JSON text of a state and of its JSON round trip (seed %i)", (seed) => {
        expect(() => checkJsonDeterminism(rule, change, target, seed)).not.toThrow();
    });
});

describe("the checks of laws 4 to 6 catch a rule which breaks them", () => {
    const tally = CASES.find((c) => c.name === "tally");
    if (tally === undefined) throw new Error("no tally case");
    const register = CASES.find((c) => c.name === "register");
    if (register === undefined) throw new Error("no register case");

    test("a rule whose value reads a stamp's time", () => {
        // The register, but its count is the winning stamp's physical time.
        const timed = {
            ...registerRule,
            valueOf: (/** @type {*} */ state) => ({ type: "events_count", count: state === undefined ? 0 : state[0][1] }),
        };
        expect(() => [21, 22, 23].forEach((seed) => checkStampOrderOnly(timed, register.change, register.target, seed)))
            .toThrow();
    });

    test("a rule whose refusal depends on the state", () => {
        // The tally, refusing an addition which would take the sum past 3.
        const capped = {
            ...tallyRule,
            admit: (/** @type {*} */ state, /** @type {*} */ changes) => {
                const next = tallyRule.admit(state, changes);
                if (tallyRule.valueOf(next).count > 3) throw new Error("past the cap");
                return next;
            },
        };
        expect(() => [31, 32, 33].forEach((seed) => checkRefusalOfTheChangeAlone(capped, tally.change, tally.refused, seed)))
            .toThrow();
    });

    test("a rule whose value's JSON depends on more than the state's JSON", () => {
        // The tally, spelling its value with the members in another order unless its
        // state is frozen.
        const spelled = {
            ...tallyRule,
            valueOf: (/** @type {*} */ state) => {
                const value = tallyRule.valueOf(state);
                return state === undefined || Object.isFrozen(state) ? value : { count: value.count, type: value.type };
            },
        };
        expect(() => [41, 42].forEach((seed) => checkJsonDeterminism(spelled, tally.change, tally.target, seed)))
            .toThrow();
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
