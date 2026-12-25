/**
 * The changes of a keyed set: `{put, remove}`, putting elements and removing keys.
 *
 * A change as a merge record carries it is canonical: it names at least one key,
 * orders `put` by key and `remove` ascending, and names every key at most once
 * across both, so one change has one persisted spelling. A change a local write
 * asks for may be in any order; `canonicalChange` brings it to that form.
 */

/**
 * @template E
 * @typedef {object} KeyedSetChange
 * @property {ReadonlyArray<E>} put
 * @property {ReadonlyArray<string>} remove
 */

class InvalidKeyedSetChangeError extends Error {
    /**
     * @param {string} name
     * @param {string} detail
     */
    constructor(name, detail) {
        super(`Not a change of ${name}: ${detail}`);
        this.name = "InvalidKeyedSetChangeError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidKeyedSetChangeError}
 */
function isInvalidKeyedSetChangeError(object) {
    return object instanceof InvalidKeyedSetChangeError;
}

/**
 * The `put` and `remove` members of a change, in whatever order.
 * @param {string} name
 * @param {unknown} change
 * @returns {{put: unknown[], remove: unknown[]}}
 */
function membersOf(name, change) {
    if (typeof change !== "object" || change === null || Array.isArray(change)) {
        throw new InvalidKeyedSetChangeError(name, "it is not an object");
    }
    const members = Object.keys(change);
    if (members.length !== 2 || !members.includes("put") || !members.includes("remove")) {
        throw new InvalidKeyedSetChangeError(name, "it must have exactly the members put and remove");
    }
    const put = Reflect.get(change, "put");
    const remove = Reflect.get(change, "remove");
    if (!Array.isArray(put) || !Array.isArray(remove)) {
        throw new InvalidKeyedSetChangeError(name, "put and remove must be arrays");
    }
    return { put, remove };
}

/**
 * A canonical change, read from a merge record. Throws an
 * `InvalidKeyedSetChangeError` for anything else.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {unknown} change
 * @returns {KeyedSetChange<E>}
 */
function readCanonicalChange(shape, change) {
    const members = membersOf(shape.name, change);
    if (members.put.length === 0 && members.remove.length === 0) {
        throw new InvalidKeyedSetChangeError(shape.name, "it changes nothing");
    }
    /** @type {E[]} */
    const put = [];
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string | undefined} */
    let previous;
    for (const candidate of members.put) {
        const element = shape.readElement(candidate);
        if (element === undefined) {
            throw new InvalidKeyedSetChangeError(shape.name, "it puts an element the node does not hold");
        }
        const key = shape.keyOf(element);
        if (previous !== undefined && !(previous < key)) {
            throw new InvalidKeyedSetChangeError(shape.name, "put is not in ascending key order with each key once");
        }
        previous = key;
        seen.add(key);
        put.push(element);
    }
    /** @type {string[]} */
    const remove = [];
    previous = undefined;
    for (const key of members.remove) {
        if (typeof key !== "string") {
            throw new InvalidKeyedSetChangeError(shape.name, "it removes a key which is not a string");
        }
        if (previous !== undefined && !(previous < key)) {
            throw new InvalidKeyedSetChangeError(shape.name, "remove is not in ascending order with each key once");
        }
        if (seen.has(key)) {
            throw new InvalidKeyedSetChangeError(shape.name, "it both puts and removes " + JSON.stringify(key));
        }
        previous = key;
        remove.push(key);
    }
    return { put, remove };
}

/**
 * The canonical change putting `put` and removing `remove`: the later of two puts
 * of one key wins, and a remove of a key wins over a put of it, as the last word
 * of one operation on that key. It may name no key.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {ReadonlyArray<E>} put
 * @param {ReadonlyArray<string>} remove
 * @returns {KeyedSetChange<E>}
 */
function canonicalChange(shape, put, remove) {
    const removed = new Set(remove);
    /** @type {Map<string, E>} */
    const puts = new Map();
    for (const element of put) {
        const key = shape.keyOf(element);
        if (!removed.has(key)) {
            puts.set(key, element);
        }
    }
    /** @type {E[]} */
    const orderedPut = [];
    for (const key of [...puts.keys()].sort()) {
        const element = puts.get(key);
        if (element !== undefined) {
            orderedPut.push(element);
        }
    }
    return { put: orderedPut, remove: [...removed].sort() };
}

/**
 * A change a local write asks for, in any order, as its canonical change. Throws
 * an `InvalidKeyedSetChangeError` for a value which is no change of the set.
 * @template E
 * @param {import('./shape').KeyedSetShape<E>} shape
 * @param {unknown} change
 * @returns {KeyedSetChange<E>}
 */
function readRequestedChange(shape, change) {
    const members = membersOf(shape.name, change);
    /** @type {E[]} */
    const put = [];
    for (const candidate of members.put) {
        const element = shape.readElement(candidate);
        if (element === undefined) {
            throw new InvalidKeyedSetChangeError(shape.name, "it puts an element the node does not hold");
        }
        put.push(element);
    }
    /** @type {string[]} */
    const remove = [];
    for (const key of members.remove) {
        if (typeof key !== "string") {
            throw new InvalidKeyedSetChangeError(shape.name, "it removes a key which is not a string");
        }
        remove.push(key);
    }
    return canonicalChange(shape, put, remove);
}

module.exports = {
    canonicalChange,
    isInvalidKeyedSetChangeError,
    readCanonicalChange,
    readRequestedChange,
};
