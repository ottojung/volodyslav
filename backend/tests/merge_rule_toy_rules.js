/**
 * Merge rules that exist only in tests, to show that the Journal reads nothing of
 * a merge node's changes or values. Both give `events_count`-shaped values, a
 * shape the graph already stores.
 *
 * - The tally: a change is a whole number other than zero, counted once however
 *   often it is admitted; the value's count is the sum. Its state is a frozen
 *   array of `[stamp text, addition]` pairs in the stamps' merge order.
 * - The register: a change is a text; the text with the greatest stamp wins, and
 *   the value's count is its length. Its state is `[stamp, text]`, or `undefined`
 *   before any change.
 */

const { compareMergeStamps } = require("../src/generators/incremental_graph");

/** @param {unknown} change */
function additionOf(change) {
    if (!Number.isSafeInteger(change) || change === 0) {
        throw new Error("a tally change is a whole number other than zero");
    }
    return Number(change);
}

/** @param {unknown} state */
function tallyEntries(state) {
    if (state === undefined) return [];
    if (!Array.isArray(state)) throw new Error("not a tally state");
    return state;
}

/** @param {unknown} state */
function sumOf(state) {
    return tallyEntries(state).reduce((sum, [, addition]) => sum + addition, 0);
}

const tallyRule = {
    admit(state, changes) {
        if (changes.length === 0) return state;
        const byStamp = new Map(tallyEntries(state));
        for (const { stamp, change } of changes) {
            byStamp.set(JSON.stringify(stamp), additionOf(change));
        }
        // Ordered by the stamps' merge order, so that the state is one JSON text
        // whatever order the changes came in, and reads no stamp but through it.
        return Object.freeze([...byStamp.entries()]
            .sort(([left], [right]) => compareMergeStamps(JSON.parse(left), JSON.parse(right))));
    },
    valueOf(state) {
        return { type: "events_count", count: sumOf(state) };
    },
    toward(state, target) {
        if (target.type !== "events_count") throw new Error("not a tally value");
        const difference = target.count - sumOf(state);
        return difference === 0 ? undefined : difference;
    },
    apply(value, change) {
        const addition = additionOf(change);
        return { value: { type: "events_count", count: value.count + addition }, change: addition };
    },
};

const registerRule = {
    admit(state, changes) {
        let winner = state;
        for (const { stamp, change } of changes) {
            if (typeof change !== "string") throw new Error("a register change is a string");
            if (winner === undefined || compareMergeStamps(stamp, winner[0]) > 0) {
                winner = Object.freeze([stamp, change]);
            }
        }
        return winner;
    },
    valueOf(state) {
        return { type: "events_count", count: state === undefined ? 0 : state[1].length };
    },
    toward(state, target) {
        const current = state === undefined ? 0 : state[1].length;
        return target.count === current ? undefined : "x".repeat(target.count);
    },
    apply(value, change) {
        if (typeof change !== "string") throw new Error("a register change is a string");
        return change.length === value.count ? undefined : { value: { type: "events_count", count: change.length }, change };
    },
};

module.exports = {
    registerRule,
    tallyRule,
};
