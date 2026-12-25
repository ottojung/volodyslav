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
 * @property {(value: object) => unknown} elementsOf - The member of a value of
 *   this node which holds its elements, or undefined for an object of another
 *   shape. The rule checks that what it returns is a list (`wholeElementsOf`).
 * @property {(left: E, right: E) => number} compare - The set's fixed order, a
 *   strict total order on elements with distinct keys.
 * @property {(ordered: E[]) => ComputedValue} valueOfOrdered - The node value
 *   holding exactly these elements, which are already in `compare` order.
 */

/**
 * The elements of a whole value of this node, or undefined for anything else: a
 * value that is not an object, an object of another shape, or one whose elements
 * are not a list. The elements themselves are not checked here: `toward` checks
 * that each has a key (`uniqueByKeyLaterWins`) and admission checks each in full
 * (`readElement`), and `apply` is handed only a value the node holds.
 * @template E
 * @param {KeyedSetShape<E>} shape
 * @param {unknown} value
 * @returns {ReadonlyArray<E> | undefined}
 */
function wholeElementsOf(shape, value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }
    const elements = shape.elementsOf(value);
    return Array.isArray(elements) ? elements : undefined;
}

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
 *
 * The list is plain JSON that may have come from another device, so an element
 * whose key cannot be read, or is not a string, is refused here with an `Error`
 * naming the set. An element with a readable key is checked in full when the
 * change holding it is admitted (`readElement`), so it is not read twice.
 * @template E
 * @param {KeyedSetShape<E>} shape
 * @param {ReadonlyArray<E>} elements
 * @returns {E[]}
 */
function uniqueByKeyLaterWins(shape, elements) {
    /** @type {Map<string, E>} */
    const byKey = new Map();
    for (const element of elements) {
        const key = readableKeyOf(shape, element);
        if (key === undefined) {
            throw new Error("an element of the target value of " + shape.name + " is not an element of it");
        }
        byKey.delete(key);
        byKey.set(key, element);
    }
    return [...byKey.values()];
}

/**
 * The key of an element of a list another device may have written, or undefined
 * when it has no string key.
 * @template E
 * @param {KeyedSetShape<E>} shape
 * @param {E} element
 * @returns {string | undefined}
 */
function readableKeyOf(shape, element) {
    if (element === null || element === undefined) {
        return undefined;
    }
    /** @type {unknown} */
    let key;
    try {
        key = shape.keyOf(element);
    } catch {
        return undefined;
    }
    return typeof key === "string" ? key : undefined;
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
    wholeElementsOf,
    uniqueByKeyLaterWins,
    valueOfElements,
};
