/**
 * Recalculation helpers for IncrementalGraph validity tracking.
 *
 * Transaction context is passed explicitly - no async_hooks or push/pop context.
 *
 * Async-boundary safety:
 * All awaits in this module are protected by the dome nighttime activity lock
 * held by the calling pullNode scope. The Transaction object (tx) and its batch
 * are local parameters — no captured reference to _computed.schemaStorage or
 * _computed.identifierLookup survives across await outside the lock.
 * incrementalGraph (the IncrementalGraphClass instance) is a stable reference
 * that is never replaced; storage getters on it resolve against the current
 * replica at each property access.
 */

/** @typedef {import('./graph_state').BatchBuilder} BatchBuilder */
/** @typedef {import('./graph_state').Transaction} Transaction */
/** @typedef {import('./types').ResolvedConcreteNode} ResolvedConcreteNode */
/** @typedef {import('./types').RecomputeResult} RecomputeResult */
/** @typedef {import('./types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./types').NodeKeyString} NodeKeyString */
/** @typedef {import('./types').ConstValue} ConstValue */
/** @typedef {import('./types').ComputedValue} ComputedValue */

/**
 * @typedef {object} IncrementalGraphRecomputeAccess
 * @property {import('./graph_state').GraphStorage} storage
 * @property {import('../../datetime').Datetime} datetime
 * @property {import('../../sleeper').SleepCapability} sleeper
 */

const { makeInvalidComputorReturnValueError, makeInvalidUnchangedError } = require("./errors");
const { isUnchanged } = require("./unchanged");
const { canonicalJournalTimestamp } = require("./journal");
const { fromISOString } = require("../../datetime");
const {
    computedValueViolation,
    nodeIdentifierToString,
    ReplicaStateInvariantError,
    storedValueHash,
} = require("./database");
const { lookupNodeIdentifier } = require("./graph_state");
const { normalizeInputEdges } = require("./database");
const { propagatePotentiallyOutdated } = require("./propagation");
const { removeIncomingValidity } = require("./validity");
const { stageMaterialization, stageRevalidation, stageValueInvalidations } = require("./emit");

/**
 * Return true when every dependency in inputEdges has a validity flag for N.
 * @param {BatchBuilder} batch
 * @param {NodeIdentifier} nId
 * @param {NodeIdentifier[]} inputEdges
 * @returns {Promise<boolean>}
 */
async function allIncomingValidityPresent(batch, nId, inputEdges) {
    if (inputEdges.length === 0) return false;
    const nIdStr = nodeIdentifierToString(nId);
    for (const depId of inputEdges) {
        const validSet = await batch.valid.get(depId);
        if (validSet === undefined || !validSet.some(id => nodeIdentifierToString(id) === nIdStr)) {
            return false;
        }
    }
    return true;
}

/**
 * Add N to valid[D] for each dependency D in inputEdges.
 * Records add mutations that are resolved against the latest committed
 * state at commit time under the darkroom lock to prevent lost updates.
 * @param {BatchBuilder} batch
 * @param {NodeIdentifier} nId
 * @param {NodeIdentifier[]} inputEdges
 * @returns {void}
 */
function addIncomingValidity(batch, nId, inputEdges) {
    for (const depId of inputEdges) {
        batch.valid.add(depId, nId);
    }
}

/**
 * Handle Unchanged computor result: add validity flags and preserve valid[N].
 * @param {ResolvedConcreteNode} nodeDefinition
 * @param {NodeIdentifier} nodeIdentifier
 * @param {NodeIdentifier[]} inputEdges
 * @param {Transaction} tx
 * @returns {Promise<void>}
 */
async function handleUnchanged(nodeDefinition, nodeIdentifier, inputEdges, tx) {
    addIncomingValidity(tx.batch, nodeIdentifier, inputEdges);
    tx.batch.freshness.put(nodeIdentifier, "up-to-date");
    await stageRevalidation(tx, nodeDefinition.outputKey, inputEdges);
}

/**
 * Handle changed value computor result: clear old validity, write new value, record new flags.
 *
 * Validity removals and clears are recorded as mutations and resolved
 * against the latest committed state at commit time to prevent lost
 * updates when concurrent transactions modify overlapping validity sets.
 *
 * `downstream` is this transaction's view of the outgoing set, which includes
 * the adds it already recorded for this node, so it may name a dependent the
 * committed set does not hold. The clear is not scoped to it: a clear empties
 * the set, so it withdraws strictly more than the propagation walked. The
 * extra withdrawal is the conservative direction — a dependent left without a
 * proof recomputes rather than revalidating a cache.
 *
 * The propagation is scoped to what this transaction read, and that is the
 * limit of what a staleness notification from here can reach: a dependent which
 * another transaction commits against the value occurrence this transaction is
 * about to supersede is not in `downstream` and is not marked stale here. That
 * dependent is not lost. The clear withdraws its proof regardless, and the
 * commit seam resolves the clear against the latest committed state under the
 * publication lock, so it marks every dependent the clear withdrew potentially
 * outdated in the same atomic write (`publishWithdrawnProofs` in
 * `graph_state.js`). Marking it here would not be correct: at this point the
 * transaction does not yet know which committed dependents its clear withdraws.
 *
 * @param {IncrementalGraphRecomputeAccess} incrementalGraph
 * @param {ResolvedConcreteNode} nodeDefinition
 * @param {NodeIdentifier} nodeIdentifier
 * @param {NodeIdentifier[]} inputEdges
 * @param {ComputedValue} newValue
 * @param {boolean} alreadyMaterialized
 * @param {Transaction} tx
 * @returns {Promise<void>}
 */
async function handleChanged(incrementalGraph, nodeDefinition, nodeIdentifier, inputEdges, newValue, alreadyMaterialized, tx) {
    const batch = tx.batch;
    removeIncomingValidity(batch, nodeIdentifier, inputEdges);
    const downstream = await batch.valid.get(nodeIdentifier);
    batch.valid.clear(nodeIdentifier);
    const becameStale = await propagatePotentiallyOutdated(incrementalGraph.storage, batch, downstream);
    const datetime = incrementalGraph.datetime;
    // Journal ValueEvents require a canonical UTC instant. DateTime itself
    // preserves its caller's timezone, so normalize only at this boundary.
    const nowIso = canonicalJournalTimestamp(datetime.now().toMillis());
    batch.values.put(nodeIdentifier, newValue);


    const existingTimestamp = await batch.timestamps.get(nodeIdentifier);
    if (alreadyMaterialized === true) {
        if (existingTimestamp === undefined) {
            throw new ReplicaStateInvariantError("pull", "has no timestamps entry", nodeIdentifierToString(nodeIdentifier));
        }
        batch.timestamps.put(nodeIdentifier, {
            // Preserve the historical creation instant, not its local-zone
            // spelling. Journal requires canonical whole-millisecond UTC text.
            createdAt: canonicalJournalTimestamp(fromISOString(existingTimestamp.createdAt).toMillis()),
            modifiedAt: nowIso,
        });
    } else {
        batch.timestamps.put(nodeIdentifier, {
            createdAt: nowIso,
            modifiedAt: nowIso,
        });
    }

    addIncomingValidity(batch, nodeIdentifier, inputEdges);
    batch.freshness.put(nodeIdentifier, "up-to-date");
    const timestamps = await batch.timestamps.get(nodeIdentifier);
    if (timestamps === undefined) {
        throw new ReplicaStateInvariantError("pull", "has no timestamps entry", nodeIdentifierToString(nodeIdentifier));
    }
    await stageMaterialization(
        tx,
        nodeDefinition.outputKey,
        nodeIdentifier,
        inputEdges,
        newValue,
        timestamps.createdAt,
        timestamps.modifiedAt
    );
    await stageValueInvalidations(tx, nodeDefinition.outputKey, becameStale);
}

/**
 * The stored value of a materialized node, read through its blob when it has one. A
 * dropped blob is `MissingDataError`.
 * @param {BatchBuilder} batch
 * @param {NodeIdentifier} nodeIdentifier
 * @returns {Promise<ComputedValue>}
 */
async function requireStoredValue(batch, nodeIdentifier) {
    const value = await batch.values.get(nodeIdentifier);
    if (value === undefined) {
        throw new ReplicaStateInvariantError("pull", "has no cached value", nodeIdentifierToString(nodeIdentifier));
    }
    return value;
}

/**
 * @param {IncrementalGraphRecomputeAccess} incrementalGraph
 * @param {(nodeKeyStr: NodeKeyString) => Promise<ComputedValue>} pullDependency
 * @param {ResolvedConcreteNode} nodeDefinition
 * @param {Transaction} tx
 * @returns {Promise<RecomputeResult>}
 */
async function internalMaybeRecalculate(
    incrementalGraph,
    pullDependency,
    nodeDefinition,
    tx
) {
    const batch = tx.batch;
    const nodeIdentifier = nodeDefinition.outputIdentifier;
    const oldValueUse = nodeDefinition.oldValueUse;
    // A row whose bytes are dropped is read only where its value is needed: always for a
    // computor that may use it in any way (the read throws `MissingDataError`, before any
    // input is pulled), and otherwise only to answer from the cache.
    const oldStub = await batch.values.droppedStub(nodeIdentifier);
    const oldValue = oldStub === undefined || oldValueUse === undefined
        ? await batch.values.get(nodeIdentifier)
        : undefined;
    const materialized = oldValue !== undefined || oldStub !== undefined;
    if (nodeDefinition.alreadyMaterialized === true && !materialized) {
        throw new ReplicaStateInvariantError("pull", "has no cached value", nodeIdentifierToString(nodeIdentifier));
    }

    /** @type {Array<ComputedValue>} */
    const inputValues = [];
    /** @type {NodeIdentifier[]} */
    const inputIdentifiers = [];

    for (let index = 0; index < nodeDefinition.inputKeys.length; index++) {
        const inputKey = nodeDefinition.inputKeys[index];
        if (inputKey === undefined) {
            throw new Error(`Missing input key for node ${nodeDefinition.outputKey}`);
        }
        const inputValue = await pullDependency(inputKey);
        inputValues.push(inputValue);

        const inputIdentifier = lookupNodeIdentifier(tx, inputKey);
        if (inputIdentifier === undefined) {
            throw new Error(
                `Missing identifier for input ${String(inputKey)} after pull`
            );
        }
        inputIdentifiers.push(inputIdentifier);
    }

    // inputIdentifiers are inputPositions (preserving duplicates for computor args).
    // inputEdges are the normalized structural dependency-edge list.
    const inputEdges = normalizeInputEdges(inputIdentifiers);

    // Cache predicate: reuse cached value iff:
    // 1. cached value exists,
    // 2. inputEdges is non-empty,
    // 3. valid[D].has(N) for every D in inputEdges.
    if (materialized && inputEdges.length > 0) {
        const allPresent = await allIncomingValidityPresent(batch, nodeIdentifier, inputEdges);
        if (allPresent) {
            const cachedValue = oldValue ?? await requireStoredValue(batch, nodeIdentifier);
            const previousFreshness = await batch.freshness.get(nodeIdentifier);
            batch.freshness.put(nodeIdentifier, "up-to-date");
            if (previousFreshness !== "up-to-date") {
                // A cache read which changes no persisted state authors no record; a read
                // which restores a stale node to fresh is a semantic change, so it is
                // explained by a certificate for the occurrence it kept.
                await stageRevalidation(tx, nodeDefinition.outputKey, inputEdges);
            }
            return { value: cachedValue, status: "cached" };
        }
    }

    const computedValue = await nodeDefinition.computor(inputValues, oldValueUse === "ignored" ? undefined : oldValue);

    if (isUnchanged(computedValue)) {
        if (!materialized) {
            throw makeInvalidUnchangedError(nodeDefinition.outputKey);
        }
    } else if (computedValue === null || computedValue === undefined) {
        throw makeInvalidComputorReturnValueError(
            nodeDefinition.outputKey,
            computedValue
        );
    } else {
        // The Journal holds a value as opaque JSON, so the graph checks the shape of
        // what a computor returns before it enters the graph.
        const violation = computedValueViolation(computedValue);
        if (violation !== undefined) {
            throw makeInvalidComputorReturnValueError(nodeDefinition.outputKey, computedValue, violation);
        }
    }

    // Dependencies were pulled before the computor runs; their own pull transactions
    // establish up-to-date freshness and timestamps.

    if (isUnchanged(computedValue)) {
        await handleUnchanged(nodeDefinition, nodeIdentifier, inputEdges, tx);

        const result = await batch.values.get(nodeIdentifier);
        if (result === undefined) {
            throw makeInvalidUnchangedError(nodeDefinition.outputKey);
        }
        return { value: result, status: "unchanged" };
    }

    // A `compared` computor given no old value because its bytes are dropped would have
    // returned Unchanged exactly when its value is stored as the same text, so the
    // stub's hash decides instead of the dropped bytes.
    if (oldStub !== undefined && oldValue === undefined && oldValueUse === "compared" &&
        storedValueHash(computedValue) === oldStub.sha256) {
        await handleUnchanged(nodeDefinition, nodeIdentifier, inputEdges, tx);
        return { value: computedValue, status: "unchanged" };
    }

    await handleChanged(incrementalGraph, nodeDefinition, nodeIdentifier, inputEdges, computedValue, nodeDefinition.alreadyMaterialized, tx);
    return { value: computedValue, status: "changed" };
}

module.exports = {
    internalMaybeRecalculate,
};
