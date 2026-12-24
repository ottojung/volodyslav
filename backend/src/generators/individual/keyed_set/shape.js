/**
 * The shape of a keyed set: a node value holding elements, each with a key, at
 * most one element per key, in a fixed order.
 *
 * `all_events` holds entries keyed by entry id in date order, `deleted_entries`
 * holds entry ids keyed by themselves in ascending order. A keyed set's merge
 * rule (`./index.js`) needs to know no more about its node than this.
 */

/** @typedef {import('../../incremental_graph/types').ComputedValue} ComputedValue */

/**
 * @template E
 * @typedef {object} KeyedSetShape
 * @property {string} name - The node's name, for error messages.
 * @property {(element: unknown) => E | undefined} readElement - The element, if
 *   `element` is one this set holds, else undefined.
 * @property {(element: E) => string} keyOf - The key of an element.
 * @property {(value: ComputedValue) => ReadonlyArray<E> | undefined} elementsOf -
 *   The elements of a value of this node, or undefined for a value of another shape.
 * @property {(left: E, right: E) => number} compare - The set's fixed order, a
 *   strict total order on elements with distinct keys.
 * @property {(ordered: E[]) => ComputedValue} valueOfOrdered - The node value
 *   holding exactly these elements, which are already in `compare` order.
 */

/**
 * Is `left` the same element as `right`, as JSON?
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function sameElement(left, right) {
    return left === right || JSON.stringify(left) === JSON.stringify(right);
}

/**
 * The elements of a whole value, each key once: of two elements with one key the
 * later in the list wins. A list written before the node had merge records may
 * hold one key twice; the set holds one element per key.
 * @template E
 * @param {KeyedSetShape<E>} shape
 * @param {ReadonlyArray<E>} elements
 * @returns {E[]}
 */
function uniqueByKeyLaterWins(shape, elements) {
    /** @type {Map<string, E>} */
    const byKey = new Map();
    for (const element of elements) {
        const key = shape.keyOf(element);
        byKey.delete(key);
        byKey.set(key, element);
    }
    return [...byKey.values()];
}

/**
 * The value holding `elements`, in the set's order.
 * @template E
 * @param {KeyedSetShape<E>} shape
 * @param {E[]} elements
 * @returns {ComputedValue}
 */
function valueOfElements(shape, elements) {
    return shape.valueOfOrdered(elements.slice().sort(shape.compare));
}

module.exports = {
    sameElement,
    uniqueByKeyLaterWins,
    valueOfElements,
};
