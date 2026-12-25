/**
 * Reading a persisted replica as the startup gate's pre-Journal source.
 *
 * The canonical-bootstrap decision needs a validated `LegacyBootstrapState`, and
 * `journal/bootstrap` builds that value from a weak observation rather than from
 * storage: it owns the rejection list, so a source which is not supported is rejected
 * by the same rule everywhere it is read. This module is only the reader which produces
 * that observation from a replica, and it reads through the replica's own persisted
 * metadata so it introduces no second notion of what a replica contains.
 *
 * The two facts it reports are the two the gate needs and no more:
 *
 * - `materializedNodes`, read through the replica's `identifiers_keys_map`, so a
 *   materialized node is a node the replica persists an identifier for;
 * - `legacyState`, the validated source, absent exactly when the replica materializes
 *   nothing at all.
 *
 * A stored value may be older than the release which stored it: every release keeps the
 * values it finds, so one a node computed long ago is there until something asks for the
 * node again. A value the graph does not accept is therefore taken without, wherever the
 * graph can compute it again (`withoutUnacceptedValues`), and refuses the source only
 * when it is one nobody can compute again: the user's.
 *
 * It reads the graph alone. Whether a replica which holds Journal records is a
 * pre-Journal source at all is the gate's to decide first.
 */

/** @typedef {import('./journal/errors').AnyJournalError} JournalError */
/** @typedef {import('./database/types').NodeIdentifier} NodeIdentifier */
/** @typedef {import('./database/types').NodeKeyString} NodeKeyString */
/** @typedef {import('./database/root_database').SchemaStorage} SchemaStorage */
/** @typedef {import('./journal').LegacyBootstrapState} LegacyBootstrapState */
/** @typedef {import('./database/graph_scheme').GraphScheme} GraphScheme */
/** @typedef {import('./types').NodeDef} NodeDef */
/** @typedef {import('./types').NodeName} NodeName */
/** @typedef {import('./types').CompiledNode} CompiledNode */

const {
    computedValueViolation,
    deriveCurrentInputKeys,
    deserializeNodeKey,
    GRAPH_SCHEME_KEY,
    IDENTIFIERS_KEY,
    LAST_NODE_INDEX_KEY,
    nodeIdentifierFromString,
    nodeIdentifierToString,
    nodeKeyStringToString,
    parseGraphScheme,
    stringToNodeKeyString,
} = require("./database");
const { compileValidatedGraphSchema, mergeOfHeadIndex } = require("./graph_schema");
const { isJournalError, makeJournalPublicationError, makeJournalVersionCompatibilityError } = require("./journal");
const { readLegacyBootstrapState, restatedValue } = require("./journal");

/**
 * @typedef {object} ReadPreJournalResult
 * @property {number} materializedNodes - How many nodes the replica persists.
 * @property {LegacyBootstrapState | undefined} legacyState - The validated supported
 *   pre-Journal source, absent when the replica materializes no node.
 * @property {ReadonlyArray<string>} leftOut - The nodes the replica persists and the
 *   source leaves out, to be computed again (`withoutUnacceptedValues`).
 */

/**
 * @typedef {object} ObservedNode
 * @property {string} nodeKeyString
 * @property {NodeIdentifier} nodeIdentifier
 * @property {import('./database/types').ComputedValue} payload
 * @property {string} createdAt
 * @property {string} modifiedAt
 * @property {boolean} upToDate
 * @property {Array<string>} validInputs
 */

/**
 * Read the active replica's persisted state for the bootstrap gate.
 *
 * The gate needs two facts and nothing else: whether the replica materializes anything,
 * and, if it does, the validated supported pre-Journal source those materializations
 * are. The source is read through the replica's own persisted
 * `identifiers_keys_map`, `last_node_index` and `global/graph_scheme`, so a replica
 * which is not a supported pre-Journal source is rejected by the subfolder's own
 * boundary check rather than by a second rule here.
 *
 * @param {SchemaStorage} storage - The active replica's storage.
 * @param {Array<NodeDef>} nodeDefs - The running release's node definitions.
 * @returns {Promise<ReadPreJournalResult | JournalError>}
 */
async function readPreJournalSourceState(storage, nodeDefs) {
    const { headIndex } = compileValidatedGraphSchema(nodeDefs);
    const graphSchemeString = await storage.global.get(GRAPH_SCHEME_KEY);
    const lastNodeIndex = await storage.global.get(LAST_NODE_INDEX_KEY);
    const serializedLookup = await storage.global.get(IDENTIFIERS_KEY);
    const entries = identifierEntriesOf(serializedLookup);
    if (entries === undefined) {
        return makeJournalPublicationError(
            "the replica persists an identifier lookup which is not a list of identifier/key pairs"
        );
    }
    if (entries.length === 0) {
        return { materializedNodes: 0, legacyState: undefined, leftOut: [] };
    }
    /** @type {Map<string, string>} */
    const keyByIdentifier = new Map();
    /** @type {Map<string, Set<string>>} */
    const inputIdentifiersByDependent = new Map();
    for (const [identifier, key] of entries) {
        keyByIdentifier.set(nodeIdentifierToString(identifier), nodeKeyStringToString(key));
    }
    for (const [identifier] of entries) {
        for (const dependent of (await storage.valid.get(identifier)) ?? []) {
            const dependentText = nodeIdentifierToString(dependent);
            const inputs = inputIdentifiersByDependent.get(dependentText);
            if (inputs === undefined) {
                inputIdentifiersByDependent.set(dependentText, new Set([nodeIdentifierToString(identifier)]));
                continue;
            }
            inputs.add(nodeIdentifierToString(identifier));
        }
    }
    /** @type {Array<ObservedNode>} */
    const observedNodes = [];
    // The Journal holds node values as opaque JSON, so the graph checks each legacy
    // value here, before bootstrap restates or records it.
    /** @type {Map<string, string>} */
    const violations = new Map();
    for (const [identifier, key] of entries) {
        const identifierText = nodeIdentifierToString(identifier);
        const payload = await storage.values.get(identifier);
        const timestamps = await storage.timestamps.get(identifier);
        const freshness = await storage.freshness.get(identifier);
        if (payload === undefined || timestamps === undefined || freshness === undefined) {
            return makeJournalPublicationError(
                "the pre-Journal source persists the identifier " +
                    identifierText +
                    " without a value, timestamps or a freshness flag, so it is not a supported source"
            );
        }
        const nodeKeyString = nodeKeyStringToString(key);
        const violation = computedValueViolation(payload);
        if (violation !== undefined) {
            violations.set(nodeKeyString, violation);
        }
        observedNodes.push({
            nodeKeyString,
            nodeIdentifier: identifier,
            payload,
            createdAt: timestamps.createdAt,
            modifiedAt: timestamps.modifiedAt,
            upToDate: freshness === "up-to-date",
            validInputs: directInputKeysOf(identifierText, inputIdentifiersByDependent, keyByIdentifier),
        });
    }
    const accepted = violations.size === 0
        ? observedNodes
        : withoutUnacceptedValues(observedNodes, violations, graphSchemeString, headIndex);
    if (isJournalError(accepted)) {
        return accepted;
    }
    const legacyState = readLegacyBootstrapState({
        graphSchemeString,
        lastNodeIndex,
        nodes: withReorderedReadersStale(accepted, mergeOfHeadIndex(headIndex)),
    });
    if (isJournalError(legacyState)) {
        return legacyState;
    }
    const kept = new Set(accepted.map((node) => node.nodeKeyString));
    return {
        materializedNodes: entries.length,
        legacyState,
        leftOut: observedNodes.map((node) => node.nodeKeyString).filter((key) => !kept.has(key)),
    };
}

/**
 * The observed nodes without those whose stored value the graph does not accept.
 *
 * Such a value was computed by an older release, in the shape it had then. Its node is
 * left out, so the graph does not have it, as if nothing had asked for it yet, and
 * computes it when something does. A node which reads one that is left out is left out
 * too, because a node the graph has must have all its inputs.
 *
 * A node holds what only the user can give when it has no inputs and computing it does
 * no work outside the graph: its computor can then only give back what was set
 * (`all_events`, `config`, `ontology`). A value of such a node must not be left out, so
 * it makes the whole source unsupported, before anything is written or published.
 *
 * @param {Array<ObservedNode>} observedNodes
 * @param {ReadonlyMap<string, string>} violations - Why a node's value is not accepted, by node key.
 * @param {unknown} graphSchemeString - The graph scheme the replica persists.
 * @param {Map<NodeName, CompiledNode>} headIndex - The running release's nodes.
 * @returns {Array<ObservedNode> | JournalError}
 */
function withoutUnacceptedValues(observedNodes, violations, graphSchemeString, headIndex) {
    const graphScheme = parseSourceGraphScheme(graphSchemeString);
    if (isJournalError(graphScheme)) {
        return graphScheme;
    }
    /** @type {Map<string, Array<string>>} */
    const dependentsByInput = new Map();
    for (const { nodeKeyString, nodeIdentifier } of observedNodes) {
        const nodeKey = stringToNodeKeyString(nodeKeyString);
        const inputs = deriveCurrentInputKeys(graphScheme, nodeKey).map(nodeKeyStringToString);
        const violation = violations.get(nodeKeyString);
        const { head } = deserializeNodeKey(nodeKey);
        if (violation !== undefined && inputs.length === 0 && headIndex.get(head)?.source.hasSideEffects !== true) {
            return makeJournalVersionCompatibilityError(
                "the pre-Journal source persists a value for the identifier " +
                    nodeIdentifierToString(nodeIdentifier) +
                    " which is not a node value the graph accepts (" + violation + "), so it is not a supported source",
                "a supported pre-Journal source",
                "a replica outside the supported pre-Journal source boundary"
            );
        }
        for (const input of inputs) {
            dependentsByInput.set(input, [...(dependentsByInput.get(input) ?? []), nodeKeyString]);
        }
    }
    const leftOut = new Set(violations.keys());
    // A set is iterated in insertion order, with what is added on the way.
    for (const nodeKeyString of leftOut) {
        for (const dependent of dependentsByInput.get(nodeKeyString) ?? []) {
            leftOut.add(dependent);
        }
    }
    return observedNodes.filter((node) => !leftOut.has(node.nodeKeyString));
}

/**
 * The graph scheme a pre-Journal source persists.
 *
 * @param {unknown} graphSchemeString
 * @returns {GraphScheme | JournalError} An error when the source persists a scheme this
 *   release cannot read, so startup fails before any candidate is staged or published.
 */
function parseSourceGraphScheme(graphSchemeString) {
    try {
        return parseGraphScheme(JSON.parse(String(graphSchemeString)));
    } catch (error) {
        return makeJournalVersionCompatibilityError(
            "the pre-Journal source persists a graph scheme this release cannot read (" +
                String(error) + "), so it is not a supported source",
            "a readable graph scheme",
            String(graphSchemeString)
        );
    }
}

/**
 * The observed nodes, with every reader of a reordered merge node read as stale.
 *
 * A node with a merge rule replays with the value its rule makes of the bootstrap
 * restatement of its payload (`journal/merge_contract.js` `restatedValue`). For the
 * keyed sets this is the same elements in the rule's order, while a pre-Journal
 * replica stores them in the order they were added, and a node computed from that
 * order, such as a sort which keeps equal dates in input order, may hold a value the
 * replayed order would not give. Such a reader is read as legacy-stale, so bootstrap
 * certifies it and then invalidates its value, and its next pull recomputes it; a
 * reader whose value does not depend on the order recomputes to an Unchanged result.
 *
 * @template {{nodeKeyString: string | undefined, payload: import('./journal').JsonValue, upToDate: boolean, validInputs: Array<string>}} T
 * @param {Array<T>} observedNodes
 * @param {import('./journal').MergeOf} mergeOf
 * @returns {Array<T>}
 */
function withReorderedReadersStale(observedNodes, mergeOf) {
    /** @type {Set<string>} */
    const reordered = new Set();
    for (const node of observedNodes) {
        if (node.nodeKeyString === undefined) {
            continue;
        }
        const merge = mergeOfText(node.nodeKeyString, mergeOf);
        if (merge !== undefined &&
            JSON.stringify(restatedValue(merge, node.payload, node.nodeKeyString)) !== JSON.stringify(node.payload)) {
            reordered.add(node.nodeKeyString);
        }
    }
    if (reordered.size === 0) {
        return observedNodes;
    }
    return observedNodes.map((node) => node.upToDate && node.validInputs.some((input) => reordered.has(input))
        ? { ...node, upToDate: false }
        : node);
}

/**
 * The merge rule of a persisted node key, or undefined for a key that is not a
 * merge node's (or does not parse, which reading the legacy state reports).
 * @param {string} nodeKeyString
 * @param {import('./journal').MergeOf} mergeOf
 * @returns {import('./journal').NodeMerge | undefined}
 */
function mergeOfText(nodeKeyString, mergeOf) {
    try {
        return mergeOf(deserializeNodeKey(stringToNodeKeyString(nodeKeyString)));
    } catch {
        return undefined;
    }
}

/**
 * The direct legacy inputs of one persisted node.
 *
 * The replica stores validity as the inverse relation: `valid[D]` names the dependents
 * whose current values were validated against `D`'s current value, so the direct inputs
 * of a node are the entries which name it, not the entries it names. Reading the relation
 * the other way round turns every edge into its reverse, which stages certificates over
 * the wrong inputs and makes a faithful canonical cut look forked at resume.
 *
 * @param {string} dependentText - The node whose inputs are wanted.
 * @param {Map<string, Set<string>>} inputIdentifiersByDependent - The inverted relation.
 * @param {Map<string, string>} keyByIdentifier
 * @returns {Array<string>}
 */
function directInputKeysOf(dependentText, inputIdentifiersByDependent, keyByIdentifier) {
    const inputs = inputIdentifiersByDependent.get(dependentText);
    if (inputs === undefined) {
        return [];
    }
    /** @type {Array<string>} */
    const keys = [];
    for (const input of inputs) {
        const key = keyByIdentifier.get(input);
        if (key !== undefined) {
            keys.push(key);
        }
    }
    return keys;
}

/**
 * @param {unknown} serializedLookup
 * @returns {Array<[NodeIdentifier, NodeKeyString]> | undefined}
 */
function identifierEntriesOf(serializedLookup) {
    if (!Array.isArray(serializedLookup)) {
        return undefined;
    }
    /** @type {Array<[NodeIdentifier, NodeKeyString]>} */
    const entries = [];
    for (const entry of serializedLookup) {
        if (!Array.isArray(entry) || entry.length !== 2) {
            return undefined;
        }
        const identifier = nodeIdentifierFromString(entry[0]);
        const key = stringToNodeKeyString(entry[1]);
        if (identifier instanceof Error || key instanceof Error) {
            return undefined;
        }
        entries.push([identifier, key]);
    }
    return entries;
}

/**
 * @param {SchemaStorage} storage
 * @returns {Promise<boolean>}
 */
async function journalRecordsRetained(storage) {
    for await (const key of storage.journal.keys()) {
        void key;
        return true;
    }
    return false;
}

module.exports = {
    journalRecordsRetained,
    parseSourceGraphScheme,
    readPreJournalSourceState,
    withReorderedReadersStale,
};
