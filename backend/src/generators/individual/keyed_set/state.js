/**
 * The state of a keyed set's merge rule: per key, the change with the greatest
 * stamp, either the element it put or that it removed the key.
 *
 * Taking a per-key maximum under the stamp order, which is total, makes admission
 * order- and duplicate-independent: every state holding the same stamped changes
 * holds the same winner for every key. The state is plain JSON, a frozen array of
 * `[key, stamp, element]` entries ordered by key, with `null` as the element of a
 * key whose winner removed it.
 */

const { compareMergeStamps, readMergeStamp } = require("../../incremental_graph");
const { readCanonicalChange } = require("./change");

/** @typedef {import('../../incremental_graph').MergeStamp} MergeStamp */
/** @typedef {import('../../incremental_graph').StampedChange} StampedChange */

/**
 * @template E
 * @typedef {object} Winner
 * @property {MergeStamp} stamp
 * @property {E | null} element
 */

/**
 * @template E
 * @typedef {object} KeyedSetStates
 * @property {(state: unknown) => Map<string, Winner<E>>} winnersOf
 * @property {(winners: Map<string, Winner<E>>) => ReadonlyArray<[string, MergeStamp, E | null]>} stateOf
 */

class InvalidKeyedSetStateError extends Error {
    /**
     * @param {string} name
     */
    constructor(name) {
        super(`Not a state of the merge rule of ${name}`);
        this.name = "InvalidKeyedSetStateError";
    }
}

/**
 * The states of one keyed set's rule: reading the per-key winners out of a state
 * and building a state from them. The winners of every state this rule built are
 * kept beside it, so admitting into one of them does not read it back from JSON;
 * a state read from JSON is checked entry by entry.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @returns {KeyedSetStates<E>}
 */
function makeStates(shape) {
    /** @type {WeakMap<object, Map<string, Winner<E>>>} */
    const known = new WeakMap();

    /**
     * The per-key winners of a state, in a map the caller may change.
     * @param {unknown} state
     * @returns {Map<string, Winner<E>>}
     */
    function winnersOf(state) {
        if (state === undefined) {
            return new Map();
        }
        if (typeof state !== "object" || state === null || !Array.isArray(state)) {
            throw new InvalidKeyedSetStateError(shape.name);
        }
        const built = known.get(state);
        if (built !== undefined) {
            return new Map(built);
        }
        /** @type {Map<string, Winner<E>>} */
        const winners = new Map();
        for (const entry of state) {
            if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== "string") {
                throw new InvalidKeyedSetStateError(shape.name);
            }
            const stamp = readMergeStamp(entry[1]);
            const element = entry[2] === null ? null : shape.readElement(entry[2]);
            if (stamp === undefined || element === undefined) {
                throw new InvalidKeyedSetStateError(shape.name);
            }
            winners.set(entry[0], { stamp, element });
        }
        return winners;
    }

    /**
     * The state holding `winners`.
     * @param {Map<string, Winner<E>>} winners
     * @returns {ReadonlyArray<[string, MergeStamp, E | null]>}
     */
    function stateOf(winners) {
        /** @type {Array<[string, MergeStamp, E | null]>} */
        const entries = [];
        for (const key of [...winners.keys()].sort()) {
            const winner = winners.get(key);
            if (winner !== undefined) {
                entries.push([key, winner.stamp, winner.element]);
            }
        }
        const state = Object.freeze(entries);
        known.set(state, new Map(winners));
        return state;
    }

    return { stateOf, winnersOf };
}

/**
 * Offer one key's change; the greater stamp wins.
 * @template E
 * @param {Map<string, Winner<E>>} winners
 * @param {string} key
 * @param {MergeStamp} stamp
 * @param {E | null} element
 */
function offer(winners, key, stamp, element) {
    const existing = winners.get(key);
    if (existing === undefined || compareMergeStamps(stamp, existing.stamp) > 0) {
        winners.set(key, { stamp, element });
    }
}

/**
 * Admit stamped changes into a state.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {KeyedSetStates<E>} states
 * @param {unknown} state
 * @param {ReadonlyArray<StampedChange>} changes
 * @returns {unknown}
 */
function admit(shape, states, state, changes) {
    if (changes.length === 0) {
        return state;
    }
    const winners = states.winnersOf(state);
    for (const { stamp, change } of changes) {
        const read = readCanonicalChange(shape, change);
        for (const element of read.put) {
            offer(winners, shape.keyOf(element), stamp, element);
        }
        for (const key of read.remove) {
            offer(winners, key, stamp, null);
        }
    }
    return states.stateOf(winners);
}

/**
 * The elements a state holds: those of every key whose winner put one.
 * @template E
 * @param {Map<string, Winner<E>>} winners
 * @returns {E[]}
 */
function heldElements(winners) {
    /** @type {E[]} */
    const elements = [];
    for (const winner of winners.values()) {
        if (winner.element !== null) {
            elements.push(winner.element);
        }
    }
    return elements;
}

module.exports = {
    admit,
    heldElements,
    makeStates,
};
