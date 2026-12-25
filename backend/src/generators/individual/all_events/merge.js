/**
 * The merge rule of `all_events`: a keyed set of entries, keyed by entry id.
 *
 * Every device adds entries to `all_events`, so it is written as changes
 * (`IncrementalGraph.merge`) rather than as one whole list: per entry id, the
 * change with the greatest stamp wins (`../keyed_set`). The merged list holds the
 * entries in date order: the instant of the entry date first, the entry id
 * second, the same on every device.
 */

const { fromISOString } = require("../../../datetime");
const { computedValueViolation } = require("../../incremental_graph");
const { makeKeyedSetMerge } = require("../keyed_set");

/** @typedef {import('../../../event').SerializedEvent} SerializedEvent */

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
 * second. Two spellings of one instant (one date with different offsets) are the
 * same instant, so the id orders them. An entry whose date is not readable has no
 * instant and sorts after every one that has, by id. The id is the key, so the
 * order is total on entries with distinct ids.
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
 * per entry object: a local write compares one new entry with about log n stored
 * ones, and a sort compares each entry many times.
 * @type {WeakMap<object, {date: number, id: string}>}
 */
const ENTRY_ORDER_KEYS = new WeakMap();

/**
 * @param {SerializedEvent} entry
 * @returns {{date: number, id: string}}
 */
function entryOrderOf(entry) {
    const cached = ENTRY_ORDER_KEYS.get(entry);
    if (cached !== undefined) {
        return cached;
    }
    const order = { date: instantOf(entry.date), id: entry.id };
    ENTRY_ORDER_KEYS.set(entry, order);
    return order;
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

const merge = makeKeyedSetMerge({
    name: "all_events",
    readElement: (element) => (isSerializedEntry(element) ? element : undefined),
    keyOf: (entry) => entry.id,
    elementsOf: (value) => ("type" in value && value.type === "all_events" && "events" in value ? value.events : undefined),
    compare: (left, right) => compareEntryOrder(entryOrderOf(left), entryOrderOf(right)),
    valueOfOrdered: (ordered) => ({ type: "all_events", events: ordered }),
});

module.exports = {
    merge,
};
