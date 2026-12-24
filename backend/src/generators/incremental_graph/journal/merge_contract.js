/**
 * The contract between the Journal and a merge node's merge rule.
 *
 * A node whose definition carries a merge rule (`NodeDef.merge`) is written as
 * changes: each write is a `MergeEvent` carrying one change, and the node's value
 * is what the rule makes of every change it has received. The Journal never reads
 * a change, a rule's state or the value a rule gives: it stores a change as the
 * plain JSON the rule wrote, hands it back to the rule with the change's stamp
 * (`./merge_stamp.js`), and compares values the rule gives as JSON. What a change
 * means, and what the value of the node is, the rule alone decides.
 *
 * A rule is four pure functions over plain JSON:
 *
 * - `admit(state, changes)` returns the state holding `state`'s changes and
 *   `changes` (`undefined` is the state holding none). It throws on a change the
 *   rule does not accept;
 * - `valueOf(state)` returns the node value of a state;
 * - `toward(state, target)` returns a change which, stamped greater than every
 *   change behind `state`, makes the node's value `target`, or `undefined` when
 *   `state`'s value already is `target`;
 * - `apply(value, change)` returns the value a node holding `value` holds after a
 *   local write of `change`, with the part of the change that changes it, or
 *   `undefined` when the change changes nothing.
 *
 * The laws every rule satisfies, which `incremental-graph-journal-theorems.md`
 * states and the Journal relies on:
 *
 * 1. Admission is order- and duplicate-independent: admitting one multiset of
 *    stamped changes in any grouping and order, with any change admitted any
 *    number of times, gives JSON-equal states.
 * 2. `toward` reaches its target: for a value `T` of the node and a stamp `s`
 *    greater than every stamp in `S`, `valueOf(admit(S, [{s, toward(S, T)}]))`
 *    equals `T` (or `valueOf(S)` equals `T` when `toward` returns `undefined`).
 * 3. `apply` is admission of the newest change: for a stamp `s` greater than
 *    every stamp in `S`, `apply(valueOf(S), c)` gives the value
 *    `valueOf(admit(S, [{s, c}]))`, and a change which `apply` returns admits to
 *    the same value as `c`.
 */

const { mergeStampAbove } = require("./merge_stamp");

/** @typedef {import('../database/types').ComputedValue} ComputedValue */
/** @typedef {import('./merge_stamp').MergeStamp} MergeStamp */
/** @typedef {import('./types').NodeKey} NodeKey */

/**
 * One change of a merge record with its stamp.
 * @typedef {object} StampedChange
 * @property {MergeStamp} stamp
 * @property {unknown} change
 */

/**
 * @typedef {object} NodeMerge
 * @property {(state: unknown, changes: ReadonlyArray<StampedChange>) => unknown} admit
 * @property {(state: unknown) => ComputedValue} valueOf
 * @property {(state: unknown, target: ComputedValue) => unknown} toward
 * @property {(value: ComputedValue, change: unknown) => {value: ComputedValue, change: unknown} | undefined} apply
 */

/**
 * The merge rule of a node, or undefined for a node without one, whose value is
 * its greatest-authority `ValueEvent`'s payload as usual. Built from the compiled
 * schema of the running release.
 * @typedef {(nodeKey: NodeKey) => NodeMerge | undefined} MergeOf
 */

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
    if (typeof value !== "object") {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
        return false;
    }
    return Object.values(value).every(isPlainJson);
}

/**
 * The value a node holds when its whole value `value` is restated: the value of
 * the state holding only `toward(undefined, value)` as a restatement. A whole
 * value written before the node had merge records, or one a bootstrap transports,
 * replays as this value.
 * @param {NodeMerge} merge
 * @param {ComputedValue} value
 * @returns {ComputedValue}
 */
function restatedValue(merge, value) {
    const change = merge.toward(undefined, value);
    if (change === undefined) {
        return merge.valueOf(undefined);
    }
    return merge.valueOf(merge.admit(undefined, [{ stamp: mergeStampAbove([], "bootstrap"), change }]));
}

module.exports = {
    isPlainJson,
    restatedValue,
};
