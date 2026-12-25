/**
 * A keyed set's merge rule applies a local write to the node's stored list by
 * binary search (`apply`) instead of validating, parsing and sorting every
 * element. The result must be exactly the list the rule gives for the same
 * elements restated (a full sort), for any sequence of puts, replacements and
 * removes.
 */

const { restatedValue } = require("../src/generators/incremental_graph/journal");
const { defaultMergeOf } = require("./merge_rules_helpers");

const ALL_EVENTS_RULE = defaultMergeOf({ head: "all_events" });
const DELETED_RULE = defaultMergeOf({ head: "deleted_entries" });

/** @param {number} seed */
function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

/**
 * A date drawn from a few instants, spelled in several ways, so equal instants,
 * equal texts and the id tie-break all occur.
 * @param {() => number} random
 */
function dateOf(random) {
    const day = 1 + Math.floor(random() * 4);
    const spellings = [
        `2024-01-0${day}T00:00:00.000Z`,
        `2024-01-0${day}T03:00:00.000+03:00`,
        `2024-01-0${day}T12:30:00.000Z`,
        `2024-01-0${day}T00:00:00.000Z`,
    ];
    return spellings[Math.floor(random() * spellings.length)];
}

/**
 * @param {string} id
 * @param {string} date
 * @param {string} text
 */
function entry(id, date, text) {
    return {
        id, date, original: text, input: text,
        creator: { name: "t", uuid: "00000000-0000-0000-0000-000000000001", version: "0", hostname: "h" },
    };
}

describe("applying a merge change by binary search", () => {
    test.each([1, 2, 3, 4, 5, 6])("gives the order of a full sort for all_events (seed %i)", (seed) => {
        const random = makeRandom(seed);
        let value = ALL_EVENTS_RULE.valueOf(undefined);
        /** @type {Map<string, object>} */
        const reference = new Map();
        const ids = Array.from({ length: 40 }, (_, index) => "id" + String(index).padStart(2, "0"));
        for (let step = 0; step < 300; step++) {
            const put = [];
            const remove = [];
            const count = 1 + Math.floor(random() * 3);
            for (let i = 0; i < count; i++) {
                const id = ids[Math.floor(random() * ids.length)];
                if (random() < 0.3) {
                    remove.push(id);
                } else {
                    put.push(entry(id, dateOf(random), "text " + Math.floor(random() * 3)));
                }
            }
            const applied = ALL_EVENTS_RULE.apply(value, { put, remove });
            const removed = new Set(remove);
            for (const element of put) if (!removed.has(element.id)) reference.set(element.id, element);
            for (const id of remove) reference.delete(id);
            value = applied === undefined ? value : applied.value;
            expect(value).toEqual(restatedValue(ALL_EVENTS_RULE, { type: "all_events", events: [...reference.values()] }));
        }
    });

    test.each([7, 8])("gives the order of a full sort for deleted_entries (seed %i)", (seed) => {
        const random = makeRandom(seed);
        let value = DELETED_RULE.valueOf(undefined);
        const reference = new Set();
        for (let step = 0; step < 300; step++) {
            const id = "x" + Math.floor(random() * 50);
            const applied = random() < 0.4
                ? DELETED_RULE.apply(value, { put: [], remove: [id] })
                : DELETED_RULE.apply(value, { put: [id], remove: [] });
            if (applied === undefined) continue;
            for (const key of applied.change.put) reference.add(key);
            for (const key of applied.change.remove) reference.delete(key);
            expect(applied.value).toEqual(restatedValue(DELETED_RULE, { type: "deleted_entries", ids: [...reference] }));
            value = applied.value;
        }
    });

    test("does not validate or re-sort the stored list", () => {
        const stored = [];
        const pad = (/** @type {number} */ number) => String(number).padStart(2, "0");
        for (let index = 0; index < 20000; index++) {
            const minute = index % 1000;
            const date = `${2000 + Math.floor(index / 1000)}-01-01T${pad(Math.floor(minute / 60))}:${pad(minute % 60)}:00.000Z`;
            stored.push(entry("id" + String(index).padStart(5, "0"), date, "x"));
        }
        const value = restatedValue(ALL_EVENTS_RULE, { type: "all_events", events: stored });
        const started = process.hrtime.bigint();
        for (let round = 0; round < 20; round++) {
            const applied = ALL_EVENTS_RULE.apply(value, { put: [entry("new" + round, "2024-01-01T00:00:00.000Z", "y")], remove: [] });
            expect(applied.value.events).toHaveLength(20001);
        }
        // Twenty merges into 20,000 entries; a full validation and sort per merge
        // takes over 100 ms each.
        expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1000);
    });
});
