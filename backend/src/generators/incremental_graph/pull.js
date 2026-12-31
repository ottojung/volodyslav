/**
 * Pull operations for IncrementalGraph.
 *
 * Each pull creates its own Transaction and submits its batch independently.
 * Top-level pulls and nested dependency pulls are structurally identical —
 * every call to pullNode creates a fresh Transaction with its own batch.
 * There is no shared Transaction context between caller and callee.
 *
 * Each nested pull commits its results as soon as it finishes, before the
 * parent continues. This means a dependency's writes are visible on disk
 * even if a later parent computor fails.
 *
 * pull() always returns ComputedValue (not RecomputeResult).
 *
 * Async-boundary safety:
 * Every `await` of a pull attempt in this module is protected by the dome nighttime activity lock
 * (acquired by nighttimeActivity + telescopeActivity).
 * This prevents any concurrent setCurrentReplicaPointer (which needs
 * with holidayActivity on the same key).  GraphStorage getters
 * (graph.storage.freshness, graph.storage.values, etc.) call
 * rootDatabase.getSchemaStorage() at each access, so property access chains
 * like `graph.storage.freshness.get(key)` always resolve against the
 * currently active replica — no captured reference survives across await
 * unless the lock guarantees the replica cannot change.
 * internalUnsafeInvalidate shifts the locking
 * responsibility to the caller (documented by its "unsafe" naming).
 */

/** @typedef {import('./graph_state').BatchBuilder} BatchBuilder */
/** @typedef {import('./graph_state').UserOperation} UserOperation */
/** @typedef {import('./graph_state').Transaction} Transaction */
/** @typedef {import('./types').ComputedValue} ComputedValue */
/** @typedef {import('./types').ConstValue} ConstValue */
/** @typedef {import('./types').NodeKeyString} NodeKeyString */
/** @typedef {import('./database/types').NodeName} NodeName */
/** @typedef {import('./types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./types').RecomputeResult} RecomputeResult */
/** @typedef {import('./types').ConcreteNode} ConcreteNode */
/** @typedef {import('./types').ResolvedConcreteNode} ResolvedConcreteNode */
/** @typedef {import('./database/types').NodeKeyString} StoredNodeKeyString */

const { stringToNodeName, nodeIdentifierToString, ReplicaStateInvariantError } = require("./database");
const { stringToNodeKeyString } = require("./database");
const { makeInvalidNodeError } = require("./errors");
const { nighttimeActivity, telescopeActivity } = require("./lock");
const { deserializeNodeKey, serializeNodeKey, txAllocateNodeIdentifier } = require("./database");
const { checkArity, ensureNodeNameIsHead } = require("./shared");
const { internalGetOrCreateConcreteNode } = require("./instantiation");
const { internalMaybeRecalculate } = require("./recompute");
const { lookupNodeIdentifier } = require("./graph_state");
const { withMissingDataRestarts } = require("./missing_data");
const { droppedValuesOfPull } = require("./pull_prefetch");
const { isStorageFullError } = require("../../storage_full");

/**
 * @typedef {object} IncrementalGraphPullAccess
 * @property {Map<NodeName, import('./types').CompiledNode>} headIndex
 * @property {import('../../sleeper').SleepCapability} sleeper
 * @property {import('./graph_state').GraphStorage} storage
 * @property {import('./database/root_database').RootDatabase} rootDatabase
 * @property {import('./lru_cache').ConcreteNodeCache} concreteInstantiations
 * @property {import('../../datetime').Datetime} datetime
 * @property {import('./missing_data').MissingDataSource | undefined} missingData
 */

/**
 * Read a cached value for an up-to-date node immediately.
 *
 * For an up-to-date node, the stored value is returned directly without
 * checking validity flags. The completeness of validity flags for up-to-date
 * nodes is a storage invariant enforced by writers, migrations, sync merge,
 * and validation, not by the read fast path.
 *
 * A node can only be `up-to-date` if every dependency it validated against
 * still stands. A publication which supersedes a dependency's value occurrence
 * withdraws the proofs that occurrence supported and marks the dependents it
 * left without one potentially outdated, so an `up-to-date` node here is a node
 * whose proof set is current. That is the invariant which lets this path read
 * without consulting validity, and it is what a withdrawal which did not also
 * publish staleness would break.
 *
 * Nodes that are not up-to-date fall through to internalMaybeRecalculate().
 *
 * The read goes through the operation's transaction batch, so it observes the nodes
 * the same operation has already written as well as the committed ones.
 *
 * @param {BatchBuilder} batch
 * @param {NodeIdentifier} nodeIdentifier
 * @returns {Promise<ComputedValue | undefined>}
 */
async function readUpToDateCachedValue(batch, nodeIdentifier) {
    const freshness = await batch.freshness.get(nodeIdentifier);
    const identifierString = nodeIdentifierToString(nodeIdentifier);
    if (freshness === undefined) {
        throw new ReplicaStateInvariantError("pull", "has no freshness entry", identifierString);
    }
    if (freshness !== "up-to-date" && freshness !== "potentially-outdated") {
        throw new ReplicaStateInvariantError("pull", `has invalid freshness ${String(freshness)}`, identifierString);
    }
    if (freshness !== "up-to-date") {
        return undefined;
    }
    const value = await batch.values.get(nodeIdentifier);
    if (value === undefined) {
        throw new ReplicaStateInvariantError("pull", "has no cached value", identifierString);
    }
    return value;
}

/**
 * Core pull implementation for a node by its serialized key, inside the user
 * operation which owns this node's transaction.
 *
 * Returns RecomputeResult for internal use; public pull() extracts the value.
 *
 * @param {IncrementalGraphPullAccess} graph
 * @param {NodeKeyString} nodeKeyStr
 * @param {UserOperation} operation
 * @returns {Promise<RecomputeResult>}
 */
async function pullNodeWithTelescopeHeld(graph, nodeKeyStr, operation) {
    const nodeKey = deserializeNodeKey(stringToNodeKeyString(String(nodeKeyStr)));
    const compiledNode = graph.headIndex.get(nodeKey.head);
    if (!compiledNode) {
        throw makeInvalidNodeError(nodeKey.head);
    }
    checkArity(compiledNode, nodeKey.args);
    const concreteNode = internalGetOrCreateConcreteNode(graph, nodeKeyStr, compiledNode, nodeKey.args);

    const tx = operation.transaction;
    // The transaction's own lookup and batch know about the nodes this operation has
    // already materialized, so a node materialized earlier in the same operation is
    // seen here as the already-materialized node it is.
    const outputIdentifier = lookupNodeIdentifier(tx, nodeKeyStr);
    // An identifier without a cached value is a replica whose sublevels disagree,
    // not a node this operation is materializing for the first time: a fresh
    // materialization has no identifier to begin with.
    const alreadyMaterialized = outputIdentifier !== undefined;
    if (alreadyMaterialized) {
        const cachedValue = await readUpToDateCachedValue(tx.batch, outputIdentifier);
        if (cachedValue !== undefined) {
            return { value: cachedValue, status: "cached" };
        }
    }

    // The operation's transaction captured its schema storage and identifier lookup at
    // the operation's entry (via rootDatabase.getSchemaStorage/getActiveIdentifierLookup).
    // Protected by dome nighttime activity — replica cannot change.
    const transactionOutputIdentifier = outputIdentifier ?? txAllocateNodeIdentifier(
        tx.identifierLookup,
        concreteNode.output,
        () => graph.rootDatabase.generateNodeIdentifier(),
        graph.rootDatabase,
    );
    const outputKey = concreteNode.output;
    const inputKeys = concreteNode.inputs;
    const computor = concreteNode.computor;
    const oldValueUse = compiledNode.source.oldValueUse;
    const nodeDefinition = { outputKey, inputKeys, outputIdentifier: transactionOutputIdentifier, computor, alreadyMaterialized, oldValueUse };

    // mayRecalculate delegates to internalMaybeRecalculate in recompute.js
    // which runs inside the transaction scope. All awaits inside are
    // protected by dome nighttime activity via the caller.
    const computeResult = await internalMaybeRecalculate(
        graph,
        (nestedNodeKeyStr) => internalPullByNodeKeyDuringPull(graph, nestedNodeKeyStr),
        nodeDefinition,
        tx
    );
    return { value: computeResult.value, status: computeResult.status };
}

/**
 * Top-level pull. Acquires the pull-mode lock.
 * @param {IncrementalGraphPullAccess} graph
 * @param {string} nodeName
 * @param {Array<ConstValue>} [bindings=[]]
 * @returns {Promise<ComputedValue>}
 */
async function internalPull(graph, nodeName, bindings = []) {
    ensureNodeNameIsHead(nodeName);
    const { value } = await internalSafePullWithStatus(graph, nodeName, bindings);
    return value;
}

/**
 * Top-level pull of a node whose value the user has just given to its computor. The
 * node's commit is on disk before the pull returns, because the value cannot be
 * recomputed; pulls of its inputs commit as they do in any pull.
 * @param {IncrementalGraphPullAccess} graph
 * @param {string} nodeName
 * @param {Array<ConstValue>} [bindings=[]]
 * @returns {Promise<ComputedValue>}
 */
async function internalPullUserValue(graph, nodeName, bindings = []) {
    const { value } = await pullTopLevel(graph, nodeName, bindings, (operate) => graph.storage.withUserOperation(operate), (nodeKeyStr, operation) => {
        operation.transaction.syncOnCommit();
        return pullNodeWithTelescopeHeld(graph, nodeKeyStr, operation);
    });
    return value;
}

/**
 * Top-level pull whose commit must land: a full storage's refusal fails it with that
 * refusal, rather than answering a value kept nowhere. A merge needs its node
 * materialized on disk before it changes it (`merge.js`).
 * @param {IncrementalGraphPullAccess} graph
 * @param {string} nodeName
 * @param {Array<ConstValue>} [bindings=[]]
 * @returns {Promise<ComputedValue>}
 */
async function internalPullCommitted(graph, nodeName, bindings = []) {
    const { value } = await pullTopLevel(graph, nodeName, bindings, (operate) => graph.storage.withUserOperation(operate), (nodeKeyStr, operation) =>
        pullNodeWithTelescopeHeld(graph, nodeKeyStr, operation)
    );
    return value;
}

/**
 * Run a top-level pull's own operation, whose commit a full storage may refuse. A
 * refused commit writes nothing, being one atomic batch, and the pull answers the value
 * it computed all the same, kept nowhere, so a read such as the entry list never needs
 * room (`docs/specs/skrynia-browser-runtime.md`, "Storage full"); the next pull computes
 * it again. Only the top-level node's commit is let go so: no node written depends on
 * its value, whereas a nested pull's value is what its parent's commit names, and a
 * refusal there fails the pull. A failure before the commit passes through as it is.
 * @param {IncrementalGraphPullAccess} graph
 * @param {(operation: UserOperation) => Promise<RecomputeResult>} operate
 * @returns {Promise<RecomputeResult>}
 */
async function withRecomputableCommit(graph, operate) {
    /** @type {{ result: RecomputeResult | undefined }} */
    const computed = { result: undefined };
    try {
        return await graph.storage.withUserOperation(async (operation) => {
            computed.result = await operate(operation);
            return computed.result;
        });
    } catch (error) {
        if (computed.result !== undefined && isStorageFullError(error)) return computed.result;
        throw error;
    }
}

/**
 * Pull by serialized key from inside a computor's dependency pull.
 *
 * The nested pull is its own user operation: it opens its own transaction inside its
 * own telescope and commits its graph writes and their Journal records before the
 * telescope is released and before the parent computor receives the value
 * (`incremental-graph-volatile-consistency.md` P11, `incremental-graph-locking-design.md`
 * §pull). Two consequences follow:
 * - a dependency's progress survives a parent computor's failure;
 * - a concurrent pull of the same dependency waits on its telescope and then reads the
 *   committed result, so it never recomputes the dependency from state another open
 *   transaction has already superseded, and the parent's validation basis names the
 *   occurrence the parent's computor actually received.
 * @param {IncrementalGraphPullAccess} graph
 * @param {NodeKeyString} nodeKeyStr
 * @returns {Promise<ComputedValue>}
 */
async function internalPullByNodeKeyDuringPull(graph, nodeKeyStr) {
    const { value } = await telescopeActivity(
        graph.sleeper,
        nodeKeyStr,
        () => graph.storage.withUserOperation(
            (operation) => pullNodeWithTelescopeHeld(graph, nodeKeyStr, operation)
        )
    );
    return value;
}

/**
 * Top-level pull with status. Acquires the pull-mode lock.
 * @param {IncrementalGraphPullAccess} graph
 * @param {string} nodeName
 * @param {Array<ConstValue>} [bindings=[]]
 * @returns {Promise<RecomputeResult>}
 */
async function internalSafePullWithStatus(graph, nodeName, bindings = []) {
    return await pullTopLevel(graph, nodeName, bindings, (operate) => withRecomputableCommit(graph, operate), (nodeKeyStr, operation) =>
        pullNodeWithTelescopeHeld(graph, nodeKeyStr, operation)
    );
}

/**
 * Run one top-level pull operation holding the dome at nighttime and the node's
 * telescope.
 *
 * A pull never waits for the network while it holds a lock. The dropped values it can
 * be seen to need are fetched before it takes the dome, and one it meets under the lock
 * makes the attempt fail with `MissingDataError`, after which it is fetched with no lock
 * held and the pull starts again (`missing_data.js`). Every nested pull which finished
 * has committed by then, so a restart redoes only what came after it.
 * @param {IncrementalGraphPullAccess} graph
 * @param {string} nodeName
 * @param {Array<ConstValue>} bindings
 * @param {(operate: (operation: UserOperation) => Promise<RecomputeResult>) => Promise<RecomputeResult>} inOperation - Runs the
 *   pull's own user operation (`withRecomputableCommit`, or `withUserOperation` for a value
 *   that cannot be computed again).
 * @param {(nodeKeyStr: NodeKeyString, operation: UserOperation) => Promise<RecomputeResult>} pullNode
 * @returns {Promise<RecomputeResult>}
 */
async function pullTopLevel(graph, nodeName, bindings, inOperation, pullNode) {
    ensureNodeNameIsHead(nodeName);
    const nodeKeyStr = serializeNodeKey({ head: stringToNodeName(nodeName), args: bindings });
    return await withMissingDataRestarts(
        graph.missingData,
        () => nighttimeActivity(graph.sleeper, () => telescopeActivity(
            graph.sleeper,
            nodeKeyStr,
            () => inOperation((operation) => pullNode(nodeKeyStr, operation))
        )),
        () => droppedValuesOfPull(graph, nodeKeyStr)
    );
}

module.exports = {
    internalPull,
    internalPullCommitted,
    internalPullUserValue,
    internalPullByNodeKeyDuringPull,
    internalSafePullWithStatus,
};
