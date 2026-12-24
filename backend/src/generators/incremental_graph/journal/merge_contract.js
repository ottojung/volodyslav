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
 * 4. Stamps are read only through their order (`compareMergeStamps`): renaming
 *    the stamps of every change admitted, now and later, to other stamps in the
 *    same merge order leaves every `valueOf` and `toward` JSON-equal. A rule may
 *    keep stamps in its state, but never reads a rank, a time or an author out of
 *    one. This is what lets the Journal ask a rule about a change before the
 *    change has its authority: migration stamps its restatement, and the head of
 *    a node it creates or replaces, with `mergeStampAbove`, which orders against
 *    every stamp the rule holds as the authored record will.
 * 5. Whether `admit` refuses a change depends on that change alone, not on the
 *    state, its stamp or the other changes of the batch: a batch is refused
 *    exactly when one of its changes is. So replay refuses the same records
 *    however it batches them (the oracle in one batch per node, the retained
 *    state as records arrive).
 * 6. `valueOf` and `toward` are deterministic as JSON: a state and a JSON-equal
 *    one (its JSON round trip, say) give values of one JSON text and changes of
 *    one JSON text, and the value is plain JSON. The Journal compares values as
 *    JSON text, and law 1 gives only JSON-equal states.
 */

const { mergeStampAbove } = require("./merge_stamp");

/** @typedef {import('./immutable').JsonValue} JsonValue */
/** @typedef {import('./merge_stamp').MergeStamp} MergeStamp */
/** @typedef {import('./types').NodeKey} NodeKey */

/**
 * One change of a merge record with its stamp.
 * @typedef {object} StampedChange
 * @property {MergeStamp} stamp
 * @property {unknown} change
 */

/**
 * A merge rule over node values of type `V`. The Journal holds values as opaque
 * JSON and uses a rule as `NodeMerge<JsonValue>`; the graph, which knows what its
 * values are, declares its rules over its own value type. The functions are
 * methods, so a rule over the graph's values is a rule over JSON too.
 * @template [V=JsonValue]
 * @typedef {{
 *     admit(state: unknown, changes: ReadonlyArray<StampedChange>): unknown,
 *     valueOf(state: unknown): V,
 *     toward(state: unknown, target: V): unknown,
 *     apply(value: V, change: unknown): {value: V, change: unknown} | undefined,
 * }} NodeMerge
 */

/**
 * The merge rule of a node, or undefined for a node without one, whose value is
 * its greatest-authority `ValueEvent`'s payload as usual. Built from the compiled
 * schema of the running release.
 * @typedef {(nodeKey: NodeKey) => NodeMerge | undefined} MergeOf
 */

/**
 * The value a node holds when its whole value `value` is restated: the value of
 * the state holding only `toward(undefined, value)` as a restatement. A whole
 * value written before the node had merge records, or one a bootstrap transports,
 * replays as this value.
 * @param {NodeMerge} merge
 * @param {JsonValue} value
 * @returns {JsonValue}
 */
function restatedValue(merge, value) {
    const change = merge.toward(undefined, value);
    if (change === undefined) {
        return merge.valueOf(undefined);
    }
    return merge.valueOf(merge.admit(undefined, [{ stamp: mergeStampAbove([], "bootstrap"), change }]));
}

module.exports = {
    restatedValue,
};
