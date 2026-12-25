/**
 * A local write of a change to the value a keyed set holds, which
 * `IncrementalGraph.merge` writes as the node's new value.
 */

const { canonicalChange } = require("./change");
const { sameElement, wholeElementsOf } = require("./shape");

/** @typedef {import('../../incremental_graph/types').ComputedValue} ComputedValue */

/**
 * The first index of `ordered` whose element is not before `element` in the
 * set's order: binary search, so log n comparisons.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {ReadonlyArray<E>} ordered
 * @param {E} element
 * @returns {number}
 */
function lowerBound(shape, ordered, element) {
    let low = 0;
    let high = ordered.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        const probe = ordered[middle];
        if (probe !== undefined && shape.compare(probe, element) < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * Remove `element`, which `ordered` holds, from it in place.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {E[]} ordered
 * @param {E} element
 */
function removeOrdered(shape, ordered, element) {
    const index = lowerBound(shape, ordered, element);
    if (ordered[index] !== element) {
        throw new Error("the value of " + shape.name + " is not in its merge order");
    }
    ordered.splice(index, 1);
}

/**
 * The part of a canonical change which changes `current`, together with the value
 * it leaves, or undefined when the change changes nothing.
 *
 * `current` is a value the node holds, so its elements are in the set's order
 * with each key once (every value a merge node holds is one its rule gave), and
 * they were checked when they were written. So this reads their keys without
 * checking them again, and puts and removes each changed element by binary search
 * in a copy of the list: a change of k keys to a value of n elements costs O(n)
 * to index and copy the list and O(k log n) comparisons.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {ComputedValue} current
 * @param {import('./change').KeyedSetChange<E>} requested
 * @returns {{value: ComputedValue, change: import('./change').KeyedSetChange<E>} | undefined}
 */
function applyChange(shape, current, requested) {
    const elements = wholeElementsOf(shape, current);
    if (elements === undefined) {
        throw new Error("the value of " + shape.name + " is not a " + shape.name + " value");
    }
    /** @type {Map<string, E>} */
    const byKey = new Map();
    for (const element of elements) {
        byKey.set(shape.keyOf(element), element);
    }
    const ordered = elements.slice();
    /** @type {E[]} */
    const put = [];
    for (const element of requested.put) {
        const key = shape.keyOf(element);
        const existing = byKey.get(key);
        if (existing !== undefined && sameElement(existing, element)) {
            continue;
        }
        if (existing !== undefined) {
            removeOrdered(shape, ordered, existing);
        }
        ordered.splice(lowerBound(shape, ordered, element), 0, element);
        put.push(element);
        byKey.set(key, element);
    }
    /** @type {string[]} */
    const remove = [];
    for (const key of requested.remove) {
        const existing = byKey.get(key);
        if (existing === undefined) {
            continue;
        }
        removeOrdered(shape, ordered, existing);
        byKey.delete(key);
        remove.push(key);
    }
    if (put.length === 0 && remove.length === 0) {
        return undefined;
    }
    return { value: shape.valueOfOrdered(ordered), change: canonicalChange(shape, put, remove) };
}

module.exports = {
    applyChange,
};
