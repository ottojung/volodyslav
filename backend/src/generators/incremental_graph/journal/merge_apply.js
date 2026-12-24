/**
 * Applying a change to the value a merge node holds (`./merge_operator.js`),
 * which `IncrementalGraph.merge` writes as the node's new value.
 */

const { canonicalMergeChange } = require("./merge_operator");

/** @typedef {import('../database/types').ComputedValue} ComputedValue */
/** @typedef {import('./merge_operator').MergeElement} MergeElement */
/** @typedef {import('./merge_operator').MergeOperator} MergeOperator */
/** @typedef {import('./merge_operator').MergeChange} MergeChange */

/**
 * The first index of `ordered` whose element is not before `element` in the
 * operator's order: binary search, so log n comparisons.
 * @param {MergeOperator} operator
 * @param {ReadonlyArray<MergeElement>} ordered
 * @param {MergeElement} element
 * @returns {number}
 */
function lowerBound(operator, ordered, element) {
    let low = 0;
    let high = ordered.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        const probe = ordered[middle];
        if (probe !== undefined && operator.compare(probe, element) < 0) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
}

/**
 * Remove `element`, which `ordered` holds, from it in place.
 * @param {MergeOperator} operator
 * @param {MergeElement[]} ordered
 * @param {MergeElement} element
 */
function removeOrdered(operator, ordered, element) {
    const index = lowerBound(operator, ordered, element);
    if (ordered[index] !== element) {
        throw new Error("the value of " + operator.head + " is not in its merge order");
    }
    ordered.splice(index, 1);
}

/**
 * The part of a change which changes `current`, in canonical form, together with
 * the value it leaves, or undefined when the change changes nothing.
 *
 * `current` is a value the node holds, so its elements are in the operator's
 * order with each key once (every write of a merge node's value is a fold's
 * value or `inMergeOrder`'s), and they were validated when they were written. So
 * this reads their keys without validating them again, and puts and removes each
 * changed element by binary search in a copy of the list: a change of k keys to a
 * value of n elements costs O(n) to index and copy the list and O(k log n)
 * comparisons, rather than validating, parsing and sorting all n elements. The
 * value is the one `operator.valueOf` gives for the same elements.
 * @param {MergeOperator} operator
 * @param {ComputedValue} current
 * @param {ReadonlyArray<MergeElement>} put
 * @param {ReadonlyArray<string>} remove
 * @returns {{change: MergeChange, value: ComputedValue} | undefined}
 */
function applyMergeChange(operator, current, put, remove) {
    const elements = operator.elementsOf(current);
    if (elements === undefined) {
        throw new Error("the value of " + operator.head + " is not a " + operator.head + " value");
    }
    /** @type {Map<string, MergeElement>} */
    const byKey = new Map();
    for (const element of elements) {
        byKey.set(operator.storedKeyOf(element), element);
    }
    const requested = canonicalMergeChange(operator, put, remove);
    const ordered = elements.slice();
    /** @type {MergeElement[]} */
    const effectivePut = [];
    for (const element of requested.put) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            continue;
        }
        const existing = byKey.get(key);
        if (existing !== undefined && operator.sameElement(existing, element)) {
            continue;
        }
        if (existing !== undefined) {
            removeOrdered(operator, ordered, existing);
        }
        ordered.splice(lowerBound(operator, ordered, element), 0, element);
        effectivePut.push(element);
        byKey.set(key, element);
    }
    /** @type {string[]} */
    const effectiveRemove = [];
    for (const key of requested.remove) {
        const existing = byKey.get(key);
        if (existing === undefined) {
            continue;
        }
        removeOrdered(operator, ordered, existing);
        byKey.delete(key);
        effectiveRemove.push(key);
    }
    if (effectivePut.length === 0 && effectiveRemove.length === 0) {
        return undefined;
    }
    return {
        change: { put: effectivePut, remove: effectiveRemove },
        value: operator.valueOfOrdered(ordered),
    };
}

module.exports = {
    applyMergeChange,
};
