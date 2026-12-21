/**
 * Dependency propagation helpers for MigrationStorage.
 */

const {
    nodeIdentifierToString,
    deriveInputEdges,
    deriveInputPositions,
    makeIdentifierLookup,
    stringToNodeKeyString,
    nodeKeyStringToString,
    GraphSchemeError,
} = require("./database");
const {
    makeDecisionConflictError,
    makeInvalidMigrationDecisionError,
} = require("./migration_errors");

/** @typedef {import('./database/types').ComputedValue} ComputedValue */
/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./migration_storage').ReadableMigrationStorage} ReadableMigrationStorage */

/** @typedef {import('./migration_decisions').KeepDecision} KeepDecision */
/** @typedef {import('./migration_decisions').ReplaceDecision} ReplaceDecision */
/** @typedef {import('./migration_decisions').InvalidateDecision} InvalidateDecision */
/** @typedef {import('./migration_decisions').DeleteDecision} DeleteDecision */
/** @typedef {import('./migration_decisions').CreatedFreshness} CreatedFreshness */
/** @typedef {import('./migration_decisions').CreateDecision} CreateDecision */
/** @typedef {import('./migration_decisions').Decision} Decision */

/**
 * Reads the outgoing validity frontier for a node from the previous storage.
 * @param {NodeIdentifier} nodeKey
 * @param {ReadableMigrationStorage} prevStorage
 * @returns {Promise<NodeIdentifier[]>}
 */
async function readValidDependents(nodeKey, prevStorage) {
    const dependents = await prevStorage.valid.get(nodeKey);
    return dependents !== undefined ? dependents : [];
}

/**
 * BFS propagation of DELETE to every materialized structural dependent.
 *
 * Uses scheme-derived structural dependencies rather than valid so that
 * stale nodes whose dependents are absent from valid are still discovered.
 *
 * The structural dependencies are derived in the target NodeKey representation,
 * which is the key space the target schema is written in.
 *
 * @param {object} ctx
 * @param {Set<NodeIdentifier>} ctx.materializedNodes
 * @param {Map<NodeIdentifier, Decision>} ctx.decisions
 * @param {import('./database/graph_scheme').GraphScheme} ctx.newGraphScheme
 * @param {import('./migration_target_keys').TargetKeyView} ctx.targetKeyView
 * @returns {Promise<void>}
 */
async function propagateDeletes(ctx) {
    const { materializedNodes, decisions, newGraphScheme, targetKeyView } = ctx;
    /** @type {Array<[NodeIdentifier, import('./database/types').NodeKeyString]>} */
    const candidateEntries = [];
    for (const nodeKey of materializedNodes) {
        const semanticKey = targetKeyView.keyForIdentifier(nodeKey);
        if (!(semanticKey instanceof Error)) {
            candidateEntries.push([nodeKey, semanticKey]);
        }
    }
    for (const [nodeKey, decision] of decisions) {
        if (decision.kind === "create") {
            candidateEntries.push([nodeKey, stringToNodeKeyString(decision.nodeKeyString)]);
        }
    }
    const candidateLookup = makeIdentifierLookup(candidateEntries);

    /** @type {NodeIdentifier[]} */
    const targetGraphNodes = [];
    for (const nodeKey of materializedNodes) {
        if (decisions.get(nodeKey)?.kind === "delete") continue;
        targetGraphNodes.push(nodeKey);
    }
    for (const [nodeKey, decision] of decisions) {
        if (decision.kind === "create") {
            targetGraphNodes.push(nodeKey);
        }
    }

    const queue = [];

    // §11a.2: a planned-present node whose concrete direct target input is not
    // planned present at all (never materialized and not created) requires a
    // target-absent input, so it is absent too.
    for (const nodeKey of targetGraphNodes) {
        if (!requiresUnplannedInput(newGraphScheme, candidateLookup, nodeKey)) continue;
        const existing = decisions.get(nodeKey);
        if (existing === undefined ||
            (existing.kind === "invalidate" && existing.provenance === "propagated")) {
            decisions.set(nodeKey, { kind: "delete" });
            queue.push(nodeKey);
            continue;
        }
        throw makeDecisionConflictError(nodeKey, existing.kind, "delete");
    }

    /** @type {Map<string, Set<NodeIdentifier>>} */
    const structuralDependents = new Map();
    for (const nodeKey of targetGraphNodes) {
        if (decisions.get(nodeKey)?.kind === "delete") continue;
        let record;
        try {
            record = deriveInputEdges(newGraphScheme, candidateLookup, nodeKey);
        } catch (error) {
            if (error instanceof GraphSchemeError) {
                throw makeInvalidMigrationDecisionError(error.message);
            }
            throw error;
        }
        for (const input of record) {
            const inputStr = nodeIdentifierToString(input);
            const deps = structuralDependents.get(inputStr) ?? new Set();
            deps.add(nodeKey);
            structuralDependents.set(inputStr, deps);
        }
    }

    const queued = new Set(queue);
    for (const [nodeKey, decision] of decisions) {
        if (decision.kind === "delete" && !queued.has(nodeKey)) {
            queue.push(nodeKey);
        }
    }
    let head = 0;
    while (head < queue.length) {
        const nodeKey = queue[head];
        head++;
        if (nodeKey === undefined) break;
        const nodeKeyStr = nodeIdentifierToString(nodeKey);
        const dependents = structuralDependents.get(nodeKeyStr);
        if (dependents === undefined) continue;
        for (const dep of dependents) {
            const existing = decisions.get(dep);
            if (existing?.kind === "delete") continue;
            if (existing !== undefined) {
                if (existing.kind === "invalidate" && existing.provenance === "propagated") {
                    decisions.set(dep, { kind: "delete" });
                    queue.push(dep);
                    continue;
                }
                throw makeDecisionConflictError(dep, existing.kind, "delete");
            }
            if (!materializedNodes.has(dep)) {
                throw makeDecisionConflictError(dep, "create", "delete");
            }
            decisions.set(dep, { kind: "delete" });
            queue.push(dep);
        }
    }
}




/**
 * Does the target schema give this node a concrete direct input which has no
 * planned target materialization?
 * @param {import('./database/graph_scheme').GraphScheme} graphScheme
 * @param {import('./database/identifier_lookup').IdentifierLookup} candidateLookup
 * @param {NodeIdentifier} nodeKey
 * @returns {boolean}
 */
function requiresUnplannedInput(graphScheme, candidateLookup, nodeKey) {
    const outputKey = candidateLookup.idToKey.get(nodeIdentifierToString(nodeKey));
    if (outputKey === undefined) return false;
    let positions;
    try {
        positions = deriveInputPositions(graphScheme, outputKey);
    } catch (error) {
        if (error instanceof GraphSchemeError) {
            throw makeInvalidMigrationDecisionError(error.message);
        }
        throw error;
    }
    return positions.some((inputKey) => !candidateLookup.keyToId.has(nodeKeyStringToString(inputKey)));
}

module.exports = {
    readValidDependents,
    propagateDeletes,
};
