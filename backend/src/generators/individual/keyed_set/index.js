/**
 * The merge rule of a keyed set (`./shape.js`): per key, the change with the
 * greatest stamp wins.
 *
 * A change puts elements and removes keys (`./change.js`). Per key, the winning
 * change decides: a put makes its element current, a remove makes the key
 * absent. The value holds the current element of every key in the set's order.
 * Because the Journal stamps every restatement below every ordinary change
 * (`incremental_graph` `compareMergeStamps`), a device which restates the data it
 * held before it had merge records restates it below the edits another device
 * made since, instead of undoing them.
 */

const { canonicalChange, isInvalidKeyedSetChangeError, readRequestedChange } = require("./change");
const { applyChange } = require("./apply");
const { admit, heldElements, makeStates } = require("./state");
const { sameElement, uniqueByKeyLaterWins, valueOfElements, wholeElementsOf } = require("./shape");

/** @typedef {import('../../incremental_graph/types').ComputedValue} ComputedValue */
/** @typedef {import('../../incremental_graph').NodeMerge<ComputedValue>} NodeMerge */

/**
 * The change which turns the set a state holds into `target`: it puts every
 * element of `target` the state does not hold as it is, and removes every key the
 * state holds which `target` does not. Undefined when the state already holds it.
 * `target` is plain JSON the Journal read, possibly another device's, so one that
 * is not a value of this set is refused with an `Error`.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {import('./state').KeyedSetStates<E>} states
 * @param {unknown} state
 * @param {unknown} target
 * @returns {import('./change').KeyedSetChange<E> | undefined}
 */
function toward(shape, states, state, target) {
    const wanted = wholeElementsOf(shape, target);
    if (wanted === undefined) {
        throw new Error("the target value of " + shape.name + " is not a value of it");
    }
    const winners = states.winnersOf(state);
    /** @type {Set<string>} */
    const wantedKeys = new Set();
    /** @type {E[]} */
    const put = [];
    for (const element of uniqueByKeyLaterWins(shape, wanted)) {
        const key = shape.keyOf(element);
        wantedKeys.add(key);
        const held = winners.get(key);
        if (held === undefined || held.element === null || !sameElement(held.element, element)) {
            put.push(element);
        }
    }
    /** @type {string[]} */
    const remove = [];
    for (const [key, held] of winners) {
        if (held.element !== null && !wantedKeys.has(key)) {
            remove.push(key);
        }
    }
    if (put.length === 0 && remove.length === 0) {
        return undefined;
    }
    return canonicalChange(shape, put, remove);
}

/**
 * The merge rule of a keyed set of this shape.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @returns {NodeMerge}
 */
function makeKeyedSetMerge(shape) {
    const states = makeStates(shape);
    return {
        admit: (state, changes) => admit(shape, states, state, changes),
        valueOf: (state) => valueOfElements(shape, heldElements(states.winnersOf(state))),
        toward: (state, target) => toward(shape, states, state, target),
        apply: (value, change) => applyChange(shape, value, readRequestedChange(shape, change)),
    };
}

module.exports = {
    isInvalidKeyedSetChangeError,
    makeKeyedSetMerge,
};
