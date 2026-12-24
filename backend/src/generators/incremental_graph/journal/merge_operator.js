/**
 * Merge operators: the nodes whose value is the fold of their merge records.
 *
 * Two source nodes hold sets that more than one device adds to: `all_events`, the
 * entries, and `deleted_entries`, the ids of the deleted entries. Writing either as
 * one whole value makes concurrent writes lose each other, because replay keeps
 * the greatest-authority value. A node with a merge operator is written as changes
 * instead (`MergeEvent`s), and its value is the fold of every change it has
 * received.
 *
 * A change puts elements and removes keys. Per key, the change from the merge
 * record with the greatest authority wins: a put makes the element current, a
 * remove makes the key absent. Taking a per-key maximum makes the fold commutative,
 * associative and idempotent, so every device that holds the same records holds
 * the same value whatever order they arrived in and however often.
 *
 * The operators are fixed here by node family, as the payload shapes of
 * `../database/computed_value.js` are, because the codec, well-formedness, replay
 * and the retained state all have to agree on which nodes merge without consulting
 * a schema.
 */

const { fromISOString } = require("../../../datetime");
const { computedValueViolation } = require("../database");

/** @typedef {import('../database/types').ComputedValue} ComputedValue */
/** @typedef {import('../../../event').SerializedEvent} SerializedEvent */
/** @typedef {import('./types').NodeKey} NodeKey */

/**
 * One element a merge change puts: a serialized entry for `all_events`, an entry
 * id for `deleted_entries`.
 * @typedef {SerializedEvent | string} MergeElement
 */

/**
 * The change one merge record carries, in canonical form: `put` ordered by key,
 * `remove` ordered, every key at most once across both.
 * @typedef {object} MergeChange
 * @property {ReadonlyArray<MergeElement>} put
 * @property {ReadonlyArray<string>} remove
 */

/**
 * @typedef {object} MergeOperator
 * @property {string} head - The node family this operator merges.
 * @property {(element: unknown) => string | undefined} keyOf - The key of a
 *   well-typed element, or undefined for an element this operator does not hold.
 * @property {(elements: ReadonlyArray<MergeElement>) => ComputedValue} valueOf -
 *   The node value holding exactly these elements, in the operator's fixed order.
 * @property {(value: ComputedValue) => ReadonlyArray<MergeElement> | undefined} elementsOf -
 *   The elements of a value of this node, or undefined for a value of another shape.
 * @property {(left: MergeElement, right: MergeElement) => boolean} sameElement
 * @property {(element: MergeElement) => string} storedKeyOf - The key of an
 *   element of a value this node already holds, which was validated when it was
 *   written, so it is read without validating the element again.
 * @property {(left: MergeElement, right: MergeElement) => number} compare - The
 *   operator's fixed order, a strict total order on elements with distinct keys.
 * @property {(ordered: MergeElement[]) => ComputedValue} valueOfOrdered - The node
 *   value holding exactly these elements, which are already in `compare` order.
 */

/**
 * The instant of an entry date in epoch milliseconds, or NaN when it is not a
 * readable date.
 * @param {string} date
 * @returns {number}
 */
function instantOf(date) {
    const parsed = fromISOString(date);
    return parsed.isValid ? parsed.toMillis() : NaN;
}

/**
 * The merged entry order: the instant of the entry date first, the entry id
 * second, the same on every device. Two spellings of one instant (one date with
 * different offsets) are the same instant, so the id orders them. An entry whose
 * date is not readable has no instant and sorts after every one that has, by id.
 * The id is the element's key, so the order is total on elements with distinct
 * keys.
 * @param {{date: number, id: string}} left
 * @param {{date: number, id: string}} right
 * @returns {number}
 */
function compareEntryOrder(left, right) {
    const leftValid = !Number.isNaN(left.date);
    const rightValid = !Number.isNaN(right.date);
    if (leftValid && rightValid && left.date !== right.date) {
        return left.date - right.date;
    }
    if (leftValid !== rightValid) {
        return leftValid ? -1 : 1;
    }
    if (left.id !== right.id) {
        return left.id < right.id ? -1 : 1;
    }
    return 0;
}

/**
 * The order key of an entry. Computing it parses the entry's date, so it is kept
 * per element object: a merge compares one new entry with about log n stored ones,
 * and a sort compares each entry many times. A merge (`./merge_apply.js`) and a
 * full sort (`valueOf`) both compare through `compareEntryOrder` on these keys, so
 * they agree.
 * @type {WeakMap<object, {date: number, id: string}>}
 */
const ENTRY_ORDER_KEYS = new WeakMap();

/**
 * @param {SerializedEvent} element
 * @returns {{date: number, id: string}}
 */
function entryOrderOf(element) {
    const cached = ENTRY_ORDER_KEYS.get(element);
    if (cached !== undefined) {
        return cached;
    }
    const order = { date: instantOf(element.date), id: element.id };
    ENTRY_ORDER_KEYS.set(element, order);
    return order;
}

/**
 * @param {MergeElement} element
 * @returns {SerializedEvent}
 */
function asEntry(element) {
    if (typeof element === "string") {
        throw new Error("all_events holds entries, not ids");
    }
    return element;
}

/**
 * @param {MergeElement} element
 * @returns {string}
 */
function asId(element) {
    if (typeof element !== "string") {
        throw new Error("deleted_entries holds ids, not entries");
    }
    return element;
}

/**
 * @param {unknown} element
 * @returns {element is SerializedEvent}
 */
function isSerializedEntry(element) {
    return (
        typeof element === "object" &&
        element !== null &&
        computedValueViolation({ type: "all_events", events: [element] }) === undefined
    );
}

/** @type {MergeOperator} */
const ALL_EVENTS_OPERATOR = {
    head: "all_events",
    keyOf(element) {
        return isSerializedEntry(element) ? element.id : undefined;
    },
    valueOf(elements) {
        const decorated = [];
        for (const element of elements) {
            const entry = asEntry(element);
            decorated.push({ order: entryOrderOf(entry), element: entry });
        }
        decorated.sort((left, right) => compareEntryOrder(left.order, right.order));
        return { type: "all_events", events: decorated.map((entry) => entry.element) };
    },
    elementsOf(value) {
        return value.type === "all_events" ? value.events : undefined;
    },
    sameElement(left, right) {
        return JSON.stringify(left) === JSON.stringify(right);
    },
    storedKeyOf(element) {
        return asEntry(element).id;
    },
    compare(left, right) {
        return compareEntryOrder(entryOrderOf(asEntry(left)), entryOrderOf(asEntry(right)));
    },
    valueOfOrdered(ordered) {
        return { type: "all_events", events: ordered.map(asEntry) };
    },
};

/** @type {MergeOperator} */
const DELETED_ENTRIES_OPERATOR = {
    head: "deleted_entries",
    keyOf(element) {
        return typeof element === "string" ? element : undefined;
    },
    valueOf(elements) {
        return { type: "deleted_entries", ids: elements.map(asId).sort() };
    },
    elementsOf(value) {
        return value.type === "deleted_entries" ? value.ids : undefined;
    },
    sameElement(left, right) {
        return left === right;
    },
    storedKeyOf(element) {
        return asId(element);
    },
    compare(left, right) {
        const leftId = asId(left);
        const rightId = asId(right);
        return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    },
    valueOfOrdered(ordered) {
        return { type: "deleted_entries", ids: ordered.map(asId) };
    },
};

/**
 * The merge operator of a node, or undefined for a node whose value is the
 * greatest-authority value as usual.
 * @param {NodeKey} nodeKey
 * @returns {MergeOperator | undefined}
 */
function mergeOperatorOf(nodeKey) {
    if (nodeKey.args.length !== 0) {
        return undefined;
    }
    const head = String(nodeKey.head);
    if (head === ALL_EVENTS_OPERATOR.head) {
        return ALL_EVENTS_OPERATOR;
    }
    if (head === DELETED_ENTRIES_OPERATOR.head) {
        return DELETED_ENTRIES_OPERATOR;
    }
    return undefined;
}

/**
 * Why `change` is not a canonical change of `operator`'s node, or undefined when
 * it is one.
 *
 * A canonical change holds at least one key, orders `put` by key and `remove`
 * ascending, and names every key at most once, so one change has one persisted
 * spelling.
 * @param {MergeOperator} operator
 * @param {unknown} change
 * @returns {string | undefined}
 */
function mergeChangeViolation(operator, change) {
    if (typeof change !== "object" || change === null || Array.isArray(change)) {
        return "merge change is not an object";
    }
    const members = Object.keys(change);
    if (members.length !== 2 || !members.includes("put") || !members.includes("remove")) {
        return "merge change must have exactly the members put and remove";
    }
    const put = "put" in change ? change.put : undefined;
    const remove = "remove" in change ? change.remove : undefined;
    if (!Array.isArray(put) || !Array.isArray(remove)) {
        return "merge change put and remove must be arrays";
    }
    if (put.length === 0 && remove.length === 0) {
        return "merge change changes nothing";
    }
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string | undefined} */
    let previous;
    for (const element of put) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            return "merge change puts an element " + operator.head + " does not hold";
        }
        if (previous !== undefined && !(previous < key)) {
            return "merge change put is not in ascending key order with each key once";
        }
        previous = key;
        seen.add(key);
    }
    previous = undefined;
    for (const key of remove) {
        if (typeof key !== "string") {
            return "merge change removes a key which is not a string";
        }
        if (previous !== undefined && !(previous < key)) {
            return "merge change remove is not in ascending order with each key once";
        }
        if (seen.has(key)) {
            return "merge change both puts and removes " + JSON.stringify(key);
        }
        previous = key;
    }
    return undefined;
}

/**
 * The canonical change putting `put` and removing `remove`: the later of two puts
 * of one key wins, and a remove of a key wins over a put of it, as the last word
 * of one operation on that key.
 * @param {MergeOperator} operator
 * @param {ReadonlyArray<MergeElement>} put
 * @param {ReadonlyArray<string>} remove
 * @returns {MergeChange}
 */
function canonicalMergeChange(operator, put, remove) {
    const removed = new Set(remove);
    /** @type {Map<string, MergeElement>} */
    const puts = new Map();
    for (const element of put) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            throw new Error("a merge change for " + operator.head + " puts an element it does not hold");
        }
        if (!removed.has(key)) {
            puts.set(key, element);
        }
    }
    /** @type {MergeElement[]} */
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
 * Does `value` already hold its elements in the operator's fixed order, with each
 * key once? A value written before merge operators existed holds them in the
 * order they were added, and a reader computed from it may depend on that order.
 * @param {MergeOperator} operator
 * @param {ComputedValue} value
 * @returns {boolean}
 */
function isInMergeOrder(operator, value) {
    const elements = operator.elementsOf(value);
    if (elements === undefined) {
        return false;
    }
    const canonical = operator.elementsOf(operator.valueOf(elements));
    if (canonical === undefined || canonical.length !== elements.length) {
        return false;
    }
    /** @type {Set<string>} */
    const seen = new Set();
    for (let index = 0; index < elements.length; index++) {
        const element = elements[index];
        const ordered = canonical[index];
        if (element === undefined || ordered === undefined) {
            return false;
        }
        const key = operator.keyOf(element);
        if (key === undefined || seen.has(key) || key !== operator.keyOf(ordered)) {
            return false;
        }
        seen.add(key);
    }
    return true;
}

/**
 * The elements of a whole value written before merge operators existed, each key
 * once: of two elements with one key the later in the list wins, as the later of
 * two puts of one key wins in `canonicalMergeChange`. That release appended an
 * entry whose id was already listed rather than replacing it, so such a list may
 * hold one key twice; the fold holds one element per key.
 * @param {MergeOperator} operator
 * @param {ReadonlyArray<MergeElement>} elements
 * @returns {MergeElement[]}
 */
function uniqueByKeyLaterWins(operator, elements) {
    /** @type {Map<string, MergeElement>} */
    const byKey = new Map();
    for (const element of elements) {
        const key = operator.keyOf(element);
        if (key === undefined) {
            continue;
        }
        byKey.delete(key);
        byKey.set(key, element);
    }
    return [...byKey.values()];
}

/**
 * The value a node holds as replay gives it: for a node with a merge operator the
 * same elements, each key once with the later of two elements winning, in the
 * operator's order; for every other node `value` itself.
 * @param {NodeKey} nodeKey
 * @param {ComputedValue} value
 * @returns {ComputedValue}
 */
function inMergeOrder(nodeKey, value) {
    const operator = mergeOperatorOf(nodeKey);
    const elements = operator === undefined ? undefined : operator.elementsOf(value);
    if (operator === undefined || elements === undefined) {
        return value;
    }
    return operator.valueOf(uniqueByKeyLaterWins(operator, elements));
}

module.exports = {
    canonicalMergeChange,
    inMergeOrder,
    isInMergeOrder,
    mergeChangeViolation,
    mergeOperatorOf,
    uniqueByKeyLaterWins,
};
