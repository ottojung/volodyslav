/**
 * Plain JSON, and deep immutability for the JSON values a record owns.
 *
 * A record is a persisted fact: its canonical meaning is decided once, when it is
 * built, and every later comparison of that meaning — a fork check, a canonical
 * encoding — must see the same bytes. Freezing only the record's own properties
 * would leave its `id`, `authorityTime`, `node`, `payload`, `basis` and `scope`
 * reachable and writable, so a caller holding one of those objects could change a
 * record's canonical meaning after the record had been validated, filed into a
 * replica and compared for forks.
 *
 * The values reached this way are JSON by definition — a `NodeKey` is a node name
 * plus `ConstValue` arguments, and a payload or a merge change is opaque plain
 * JSON (`isPlainJson`) — so every array and plain object reachable from them can
 * be rebuilt as a frozen copy.
 *
 * The copy is what makes the record independent of its caller: the caller keeps
 * an object it may still mutate, and the record keeps one it cannot. A record
 * which froze the caller's object instead would make the caller's own state
 * depend on whether a record had already been built from it.
 */

/**
 * A node value or a merge change as the Journal holds it: plain JSON
 * (`isPlainJson`). The Journal never reads one; what it means is the graph's to
 * decide, so the type names no shape.
 * @typedef {unknown} JsonValue
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Is `value` plain JSON: null, a boolean, a finite number, a string, or an array or
 * plain object of plain JSON?
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainJson(value) {
    if (value === null || typeof value === "boolean" || typeof value === "string") {
        return true;
    }
    if (typeof value === "number") {
        return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
        return value.every(isPlainJson);
    }
    return isPlainObject(value) && Object.values(value).every(isPlainJson);
}

/**
 * A detached, deeply frozen copy of a JSON-shaped value.
 *
 * Nominal values reached inside the copy — a `JournalAuthor`, a `JournalSequence`,
 * a `JournalRecordId`, a `ValidationBasisEntry`, an `InvalidateScope` — are not
 * plain objects, so they are carried by reference rather than rebuilt. Each of
 * their classes freezes itself at construction, which is what makes the reference
 * the copy carries safe, and rebuilding one would discard its nominal identity.
 *
 * The result is `unknown` rather than the argument's type because a copy is a
 * different object and therefore has to be re-accepted by the guard for the shape
 * it claims to have.
 * @param {unknown} value
 * @returns {unknown}
 */
function deepFrozenCopy(value) {
    if (Array.isArray(value)) {
        return Object.freeze(value.map((element) => deepFrozenCopy(element)));
    }
    if (isPlainObject(value)) {
        /** @type {Record<string, unknown>} */
        const copy = {};
        for (const key of Object.keys(value)) {
            copy[key] = deepFrozenCopy(value[key]);
        }
        return Object.freeze(copy);
    }
    return value;
}

/**
 * The payload a record owns: a detached, deeply frozen copy of the plain JSON
 * that `JSON.stringify` writes for `value`, which is what the record persists, or
 * `undefined` when `JSON.stringify` writes nothing for it or cannot write it.
 *
 * The graph hands a record the value a computor returned, which may hold objects
 * that are not plain JSON but write themselves as JSON; the record holds what they
 * write, so a record built from a live value and the same record decoded from its
 * persisted text hold one value. Plain JSON is copied as it is.
 * @param {unknown} value
 * @returns {JsonValue | undefined}
 */
function ownedJson(value) {
    if (isPlainJson(value)) {
        return deepFrozenCopy(value);
    }
    /** @type {string | undefined} */
    let text;
    try {
        text = JSON.stringify(value);
    } catch {
        return undefined;
    }
    if (typeof text !== "string") {
        return undefined;
    }
    return deepFrozenCopy(JSON.parse(text));
}

module.exports = {
    deepFrozenCopy,
    isPlainJson,
    ownedJson,
};
