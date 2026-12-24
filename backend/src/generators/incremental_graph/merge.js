/**
 * The merge operation of IncrementalGraph: applying a change to a node with a
 * merge operator (`journal/merge_operator.js`).
 *
 * A merge node's value is the fold of its merge records, so a write to it is a
 * change, not a new value: `merge(nodeName, put, remove)` puts elements and
 * removes keys. One merge is one user operation (after the pull which
 * materializes the node when it has no value yet): one transaction, one atomic
 * write carrying the node's folded value and modification time, the withdrawn
 * proofs and propagated staleness of its dependents, and the `MergeEvent` which
 * states the change.
 *
 * The node keeps its `ValueId`, so a dependent's certificate still names the
 * occurrence it read; what makes the dependent stale is that its certificate did
 * not observe the new merge record. Locally the operation clears the node's
 * outgoing validity, exactly as a changed value does (`recompute.js`
 * `handleChanged`), so a dependent recomputes on its next pull rather than being
 * revalidated as unchanged.
 *
 * A change which changes nothing (a put of an element the value already holds, a
 * remove of a key it does not hold) is dropped key by key, and a merge which is
 * left with no key writes nothing.
 *
 * The change is a read-modify-write of the node's whole value, so it runs while
 * holding the dome in daytime (no pull in flight) and the node's telescope (no
 * other merge of the same node in flight); see `internalMerge`.
 */

/** @typedef {import('./types').ComputedValue} ComputedValue */
/** @typedef {import('./journal/merge_operator').MergeElement} MergeElement */
/** @typedef {import('./journal/merge_operator').MergeOperator} MergeOperator */
/** @typedef {import('./journal/merge_operator').MergeChange} MergeChange */

const {
    nodeIdentifierToString,
    ReplicaStateInvariantError,
    serializeNodeKey,
    stringToNodeName,
} = require("./database");
const { applyMergeChange, canonicalJournalTimestamp, mergeOperatorOf } = require("./journal");
const { fromISOString } = require("../../datetime");
const { makeInvalidNodeError } = require("./errors");
const { daytimeActivity, telescopeActivity } = require("./lock");
const { checkArity, ensureNodeNameIsHead } = require("./shared");
const { lookupNodeIdentifier } = require("./graph_state");
const { internalPull } = require("./pull");
const { propagatePotentiallyOutdated } = require("./propagation");
const { semanticNodeOf, stageValueInvalidations } = require("./emit");

/**
 * @typedef {object} IncrementalGraphMergeAccess
 * @property {Map<import('./types').NodeName, import('./types').CompiledNode>} headIndex
 * @property {import('../../sleeper').SleepCapability} sleeper
 * @property {import('./graph_state').GraphStorage} storage
 * @property {import('./database/root_database').RootDatabase} rootDatabase
 * @property {import('./lru_cache').ConcreteNodeCache} concreteInstantiations
 * @property {import('../../datetime').Datetime} datetime
 */

/** How often a merge materializes its node before it gives up on a node which keeps disappearing. */
const MATERIALIZATION_ATTEMPTS = 3;

class NotAMergeNodeError extends Error {
    /**
     * @param {string} nodeName
     */
    constructor(nodeName) {
        super(`Node ${nodeName} has no merge operator, so it cannot be merged into`);
        this.name = "NotAMergeNodeError";
        this.nodeName = nodeName;
    }
}

/**
 * @param {unknown} object
 * @returns {object is NotAMergeNodeError}
 */
function isNotAMergeNodeError(object) {
    return object instanceof NotAMergeNodeError;
}

/**
 * Apply one change to a merge node, materializing the node first when it has no
 * value yet.
 * @param {IncrementalGraphMergeAccess} graph
 * @param {string} nodeName
 * @param {ReadonlyArray<MergeElement>} put
 * @param {ReadonlyArray<string>} remove
 * @returns {Promise<ComputedValue>} the node's value after the change
 */
async function internalMerge(graph, nodeName, put, remove) {
    ensureNodeNameIsHead(nodeName);
    const head = stringToNodeName(nodeName);
    const compiledNode = graph.headIndex.get(head);
    if (!compiledNode) {
        throw makeInvalidNodeError(head);
    }
    checkArity(compiledNode, []);
    const nodeKey = { head, args: [] };
    const operator = mergeOperatorOf(nodeKey);
    if (operator === undefined) {
        throw new NotAMergeNodeError(nodeName);
    }
    const nodeKeyStr = serializeNodeKey(nodeKey);
    for (let attempt = 0; attempt < MATERIALIZATION_ATTEMPTS; attempt++) {
        // The node is materialized first, by an ordinary pull. The change itself is
        // a daytime activity, like an invalidation, so no pull is in flight while it
        // lands: a dependent's computation, and the certificate it publishes, falls
        // wholly before the merge or wholly after it.
        //
        // Daytime admits many holders at once, and the change is a read-modify-write
        // of the node's whole value, so two merges of one node must not overlap: each
        // would write the value without the other's change while the Journal kept
        // both records. Inside daytime the merge therefore also holds the node's
        // telescope, which no pull can hold then (pulls hold it only at nighttime),
        // so the order daytime → telescope(node) → darkroom cannot deadlock with a
        // pull, and only merges of the same node wait for each other.
        await internalPull(graph, nodeName, []);
        const merged = await daytimeActivity(graph.sleeper, () => telescopeActivity(
            graph.sleeper,
            nodeKeyStr,
            () => graph.storage.withTransaction(
                (tx) => mergeInTransaction(graph, tx, nodeKeyStr, operator, put, remove)
            )
        ));
        if (merged !== undefined) {
            return merged;
        }
    }
    throw new ReplicaStateInvariantError("merge", "was removed after every pull which materialized it", String(nodeKeyStr));
}

/**
 * Apply the change within one transaction, or report that the node is not
 * materialized (a synchronization removed it after the pull) by returning
 * undefined, so the caller materializes it again.
 * @param {IncrementalGraphMergeAccess} graph
 * @param {import('./graph_state').Transaction} tx
 * @param {import('./types').NodeKeyString} nodeKeyStr
 * @param {MergeOperator} operator
 * @param {ReadonlyArray<MergeElement>} put
 * @param {ReadonlyArray<string>} remove
 * @returns {Promise<{value: ComputedValue | undefined}>}
 */
async function mergeInTransaction(graph, tx, nodeKeyStr, operator, put, remove) {
    const batch = tx.batch;
    const nodeIdentifier = lookupNodeIdentifier(tx, nodeKeyStr);
    if (nodeIdentifier === undefined) {
        return { value: undefined };
    }
    const current = await batch.values.get(nodeIdentifier);
    const timestamps = await batch.timestamps.get(nodeIdentifier);
    if (current === undefined || timestamps === undefined) {
        throw new ReplicaStateInvariantError("merge", "has no cached value or timestamps", nodeIdentifierToString(nodeIdentifier));
    }
    const effective = applyMergeChange(operator, current, put, remove);
    if (effective === undefined) {
        return { value: current };
    }
    const downstream = await batch.valid.get(nodeIdentifier);
    batch.valid.clear(nodeIdentifier);
    const becameStale = await propagatePotentiallyOutdated(graph.storage, batch, downstream ?? []);
    const modifiedAt = canonicalJournalTimestamp(graph.datetime.now().toMillis());
    batch.values.put(nodeIdentifier, effective.value);
    batch.timestamps.put(nodeIdentifier, {
        createdAt: canonicalJournalTimestamp(fromISOString(timestamps.createdAt).toMillis()),
        modifiedAt,
    });
    tx.journal.stage({ kind: "merge", node: semanticNodeOf(nodeKeyStr), change: effective.change, modifiedAt });
    await stageValueInvalidations(tx, nodeKeyStr, becameStale);
    return { value: effective.value };
}

module.exports = {
    internalMerge,
    isNotAMergeNodeError,
};
