const { serializeNodeKey, deserializeNodeKey } = require("./node_key");
const { stringToNodeName, nodeNameToString, nodeKeyStringToString, versionToString } = require("./types");
const { nodeIdentifierToString } = require("./node_identifier");
const { normalizeInputEdges } = require("./input_edges");

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return value !== null && typeof value === "object";
}

/**
 * @param {IdentifierLookup | TransactionIdentifierLookup} lookup
 * @returns {lookup is TransactionIdentifierLookup}
 */
function hasBaseLookup(lookup) {
    return "base" in lookup;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isInteger(value) {
    return Number.isInteger(value);
}

/** @typedef {import("../types").CompiledNode} CompiledNode */
/** @typedef {import("../expr").ParsedExpr} ParsedExpr */
/** @typedef {import("./types").NodeIdentifier} NodeIdentifier */
/** @typedef {import("./types").NodeKeyString} NodeKeyString */
/** @typedef {import("./identifier_lookup").IdentifierLookup} IdentifierLookup */
/** @typedef {import("./identifier_lookup").TransactionIdentifierLookup} TransactionIdentifierLookup */
/** @typedef {{head: string, args: number[]}} GraphSchemeInputTemplate */
/** @typedef {{head: string, arity: number, inputTemplates: GraphSchemeInputTemplate[]}} GraphSchemeNode */
/** @typedef {{format: 1, nodes: GraphSchemeNode[]}} GraphScheme */

const GRAPH_SCHEME_KEY = "graph_scheme";
const GRAPH_SCHEME_FORMAT = 1;

class GraphSchemeError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "GraphSchemeError";
    }
}

class MissingGraphSchemeError extends GraphSchemeError {
    /** @param {string} sourceDescription */
    constructor(sourceDescription) {
        super(
            `Missing global/graph_scheme in ${sourceDescription}: ` +
            "the source replica is versioned but has no graph_scheme key. " +
            "This indicates corruption or an incomplete migration."
        );
        this.name = "MissingGraphSchemeError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is GraphSchemeError}
 */
function isGraphSchemeError(object) {
    return object instanceof GraphSchemeError;
}

/**
 * @param {unknown} object
 * @returns {object is MissingGraphSchemeError}
 */
function isMissingGraphSchemeError(object) {
    return object instanceof MissingGraphSchemeError;
}

/**
 * @param {ParsedExpr} outputExpr
 * @returns {Map<string, number>}
 */
function outputVariablePositions(outputExpr) {
    /** @type {Map<string, number>} */
    const positions = new Map();
    for (let index = 0; index < outputExpr.args.length; index++) {
        const arg = outputExpr.args[index];
        if (arg !== undefined) {
            positions.set(arg.value, index);
        }
    }
    return positions;
}

/**
 * @param {ParsedExpr} inputExpr
 * @param {Map<string, number>} varToPosition
 * @returns {GraphSchemeInputTemplate}
 */
function templateFromExpr(inputExpr, varToPosition) {
    /** @type {number[]} */
    const args = [];
    for (const arg of inputExpr.args) {
        if (arg === undefined) {
            throw new GraphSchemeError("Input expression contains a missing argument");
        }
        const index = varToPosition.get(arg.value);
        if (index === undefined) {
            throw new GraphSchemeError(`Input variable ${arg.value} is not present in output`);
        }
        args.push(index);
    }
    return { head: nodeNameToString(inputExpr.name), args };
}

/**
 * @param {CompiledNode[]} compiledNodes
 * @returns {GraphScheme}
 */
function buildGraphSchemeFromNodeDefs(compiledNodes) {
    const nodes = compiledNodes.map((compiledNode) => ({
        head: nodeNameToString(compiledNode.head),
        arity: compiledNode.arity,
        inputTemplates: compiledNode.inputExprs.map((inputExpr) =>
            templateFromExpr(inputExpr, outputVariablePositions(compiledNode.outputExpr))
        ),
    })).sort((a, b) => a.head.localeCompare(b.head));
    return parseGraphScheme({ format: GRAPH_SCHEME_FORMAT, nodes });
}

/**
 * @param {unknown} raw
 * @returns {GraphScheme}
 */
function parseGraphScheme(raw) {
    if (raw === undefined || raw === null) {
        throw new GraphSchemeError("Missing or null graph_scheme record: cannot derive dependencies without a stored graph_scheme");
    }
    let parsed = raw;
    if (typeof raw === "string") {
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new GraphSchemeError(`Invalid graph_scheme JSON: ${detail}`);
        }
    }
    if (!isRecord(parsed)) {
        throw new GraphSchemeError("Invalid graph_scheme record");
    }
    const format = parsed["format"];
    const rawNodes = parsed["nodes"];
    if (format !== GRAPH_SCHEME_FORMAT || !Array.isArray(rawNodes)) {
        throw new GraphSchemeError("Invalid graph_scheme record");
    }
    /** @type {Set<string>} */
    const heads = new Set();
    /** @type {GraphSchemeNode[]} */
    const nodes = [];
    for (const node of rawNodes) {
        if (!isRecord(node)) {
            throw new GraphSchemeError("Invalid graph_scheme node record");
        }
        const head = node["head"];
        const arity = node["arity"];
        const inputTemplates = node["inputTemplates"];
        if (typeof head !== "string" || !Array.isArray(inputTemplates)) {
            throw new GraphSchemeError("Invalid graph_scheme node record");
        }
        if (!isInteger(arity)) {
            throw new GraphSchemeError("Invalid graph_scheme node record");
        }
        if (arity < 0) {
            throw new GraphSchemeError("Invalid graph_scheme node record");
        }
        if (heads.has(head)) {
            throw new GraphSchemeError(`Duplicate graph_scheme head: ${head}`);
        }
        heads.add(head);
        /** @type {GraphSchemeInputTemplate[]} */
        const parsedInputTemplates = [];
        for (const template of inputTemplates) {
            if (!isRecord(template)) {
                throw new GraphSchemeError(`Invalid graph_scheme input template for ${head}`);
            }
            const templateHead = template["head"];
            const templateArgs = template["args"];
            if (typeof templateHead !== "string" || !Array.isArray(templateArgs)) {
                throw new GraphSchemeError(`Invalid graph_scheme input template for ${head}`);
            }
            /** @type {number[]} */
            const args = [];
            for (const arg of templateArgs) {
                if (!isInteger(arg)) {
                    throw new GraphSchemeError(`Invalid graph_scheme arg index for ${head}: ${String(arg)}`);
                }
                if (arg < 0 || arg >= arity) {
                    throw new GraphSchemeError(`Invalid graph_scheme arg index for ${head}: ${String(arg)}`);
                }
                args.push(arg);
            }
            parsedInputTemplates.push({ head: templateHead, args });
        }
        nodes.push({ head, arity, inputTemplates: parsedInputTemplates });
    }
    nodes.sort((a, b) => a.head.localeCompare(b.head));
    for (const node of nodes) {
        for (const template of node.inputTemplates) {
            if (!heads.has(template.head)) {
                throw new GraphSchemeError(`Unknown graph_scheme input head: ${template.head}`);
            }
        }
    }
    return { format: GRAPH_SCHEME_FORMAT, nodes };
}

/**
 * @param {GraphScheme} graphScheme
 * @returns {GraphScheme}
 */
function serializeGraphScheme(graphScheme) {
    return parseGraphScheme(graphScheme);
}

/**
 * Build the canonical graph scheme JSON string from compiled node definitions.
 * The returned string is the canonical form used for exact comparison.
 * @param {CompiledNode[]} compiledNodes
 * @returns {string}
 */
function buildGraphSchemeStringFromNodeDefs(compiledNodes) {
    return JSON.stringify(serializeGraphScheme(buildGraphSchemeFromNodeDefs(compiledNodes)));
}

/**
 * @param {GraphScheme} graphScheme
 * @param {NodeKeyString} outputNodeKeyString
 * @returns {NodeKeyString[]}
 */
function deriveInputPositions(graphScheme, outputNodeKeyString) {
    const scheme = parseGraphScheme(graphScheme);
    const output = deserializeNodeKey(outputNodeKeyString);
    const outputHead = nodeNameToString(output.head);
    const node = scheme.nodes.find((candidate) => candidate.head === outputHead);
    if (node === undefined) {
        throw new GraphSchemeError(`Missing graph_scheme node for head: ${outputHead}`);
    }
    if (output.args.length !== node.arity) {
        throw new GraphSchemeError(`Arity mismatch for graph_scheme node ${outputHead}`);
    }
    return node.inputTemplates.map((template) => serializeNodeKey({
        head: stringToNodeName(template.head),
        args: template.args.map((argIndex) => {
            const arg = output.args[argIndex];
            if (arg === undefined) {
                throw new GraphSchemeError(`Missing argument ${argIndex} for graph_scheme node ${outputHead}`);
            }
            return arg;
        }),
    }));
}

/**
 * The distinct direct input keys of one node under the current schema: its input
 * positions with repeats removed, in first-position order. This is `currentInputEdges(K)`
 * of `incremental-graph-journal-replay.md`. A node may name one input at two positions;
 * its computation receives the input at both, but it has one input edge, one basis entry
 * and one validity row for it, so replay counts it once.
 *
 * @param {GraphScheme} graphScheme
 * @param {NodeKeyString} outputNodeKeyString
 * @returns {NodeKeyString[]}
 */
function deriveCurrentInputKeys(graphScheme, outputNodeKeyString) {
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {NodeKeyString[]} */
    const keys = [];
    for (const key of deriveInputPositions(graphScheme, outputNodeKeyString)) {
        const text = nodeKeyStringToString(key);
        if (!seen.has(text)) {
            seen.add(text);
            keys.push(key);
        }
    }
    return keys;
}

/**
 * @param {IdentifierLookup | TransactionIdentifierLookup} identifierLookup
 * @param {NodeKeyString} key
 * @returns {NodeIdentifier | undefined}
 */
function lookupKeyToId(identifierLookup, key) {
    const direct = identifierLookup.keyToId.get(nodeKeyStringToString(key));
    if (direct !== undefined) return direct;
    if (hasBaseLookup(identifierLookup)) {
        return identifierLookup.base.keyToId.get(nodeKeyStringToString(key));
    }
    return undefined;
}

/**
 * @param {IdentifierLookup | TransactionIdentifierLookup} identifierLookup
 * @param {NodeIdentifier} id
 * @returns {NodeKeyString | undefined}
 */
function lookupIdToKey(identifierLookup, id) {
    const idString = nodeIdentifierToString(id);
    const direct = identifierLookup.idToKey.get(idString);
    if (direct !== undefined) return direct;
    if (hasBaseLookup(identifierLookup)) {
        return identifierLookup.base.idToKey.get(idString);
    }
    return undefined;
}

/**
 * @param {GraphScheme} graphScheme
 * @param {IdentifierLookup | TransactionIdentifierLookup} identifierLookup
 * @param {NodeIdentifier} outputIdentifier
 * @returns {NodeIdentifier[]}
 */
function deriveInputEdges(graphScheme, identifierLookup, outputIdentifier) {
    const outputKey = lookupIdToKey(identifierLookup, outputIdentifier);
    if (outputKey === undefined) {
        throw new GraphSchemeError(`Missing semantic node key for identifier ${nodeIdentifierToString(outputIdentifier)}`);
    }
    const inputPositions = deriveInputPositions(graphScheme, outputKey);
    const inputIdentifiers = inputPositions.map((inputKey) => {
        const id = lookupKeyToId(identifierLookup, inputKey);
        if (id === undefined) {
            throw new GraphSchemeError(`Missing identifier for dependency ${String(inputKey)}`);
        }
        return id;
    });
    return normalizeInputEdges(inputIdentifiers);
}

/**
 * @param {GraphScheme} graphScheme
 * @param {IdentifierLookup | TransactionIdentifierLookup} identifierLookup
 * @param {NodeIdentifier} outputIdentifier
 * @returns {NodeKeyString[]}
 */
function semanticInputKeys(graphScheme, identifierLookup, outputIdentifier) {
    const outputKey = lookupIdToKey(identifierLookup, outputIdentifier);
    if (outputKey === undefined) {
        throw new GraphSchemeError(`Missing semantic node key for identifier ${nodeIdentifierToString(outputIdentifier)}`);
    }
    return deriveInputPositions(graphScheme, outputKey);
}

/**
 * Assert that the stored graph_scheme string matches the expected string exactly.
 *
 * `global/graph_scheme` is persisted initialization metadata, stored as a string.
 * This function enforces the invariant that the stored string must byte-for-byte
 * equal the current canonical graph scheme string.
 *
 * - Missing stored values fail with MissingGraphSchemeError.
 * - Non-string stored values fail with GraphSchemeError (persisted type is part of
 *   the durable format).
 * - Stored JSON is parsed for durable-format validation before exact comparison.
 *   No normalization or reserialization is performed; formatting differences are
 *   intentional and count as differences.
 *
 * @param {unknown} stored - Raw value read from global storage.
 * @param {string} expected - The exact expected graph_scheme JSON string.
 * @param {string} contextDescription - Human-readable description for error messages.
 * @returns {void}
 */
function assertExactStoredGraphSchemeMatches(stored, expected, contextDescription) {
    if (stored === undefined) {
        throw new MissingGraphSchemeError(contextDescription);
    }
    if (typeof stored !== "string") {
        throw new GraphSchemeError(
            `Invalid graph_scheme in ${contextDescription}: expected string`
        );
    }
    parseGraphScheme(stored);
    if (stored !== expected) {
        throw new GraphSchemeError(
            `Exact graph_scheme string mismatch in ${contextDescription}: ` +
            `stored scheme does not match current graph scheme. ` +
            `Formatting differences count as differences.`
        );
    }
}

/**
 * Initialize replica global metadata for a fresh database.
 *
 * Append the global keys to the caller's fresh-replica initialization batch.
 * The Journal committed metadata and empty retained state must be born in
 * that SAME atomic batch so no half-initialized replica can become visible.
 *
 * @param {import('./root_database').SchemaStorage} schemaStorage
 * @param {{ version: import('./types').Version, graphSchemeString: string }} params
 * @param {Array<*>} operations
 * @returns {void}
 */
function initializeReplicaGlobals(schemaStorage, { version, graphSchemeString }, operations) {
    operations.push(schemaStorage.global.putOp("version", versionToString(version)));
    operations.push(schemaStorage.global.putOp(GRAPH_SCHEME_KEY, graphSchemeString));
}

module.exports = {
    GRAPH_SCHEME_KEY,
    GraphSchemeError,
    MissingGraphSchemeError,
    isGraphSchemeError,
    isMissingGraphSchemeError,
    buildGraphSchemeFromNodeDefs,
    buildGraphSchemeStringFromNodeDefs,
    serializeGraphScheme,
    parseGraphScheme,
    deriveInputPositions,
    deriveCurrentInputKeys,
    deriveInputEdges,
    normalizeInputEdges,
    semanticInputKeys,
    assertExactStoredGraphSchemeMatches,
    initializeReplicaGlobals,
};
