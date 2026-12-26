const {
    compileNodeDef,
    validateNoOverlap,
    validateAcyclic,
    validateSingleArityPerHead,
    validateInputArities,
    validateHiddenReads,
} = require("./compiled_node");

const {
    buildGraphSchemeFromNodeDefs,
    buildGraphSchemeStringFromNodeDefs,
} = require("./database");

/** @typedef {import('./types').NodeDef} NodeDef */
/** @typedef {import('./types').CompiledNode} CompiledNode */
/** @typedef {import('./database/graph_scheme').GraphScheme} GraphScheme */
/** @typedef {import('./types').NodeName} NodeName */

/**
 * @typedef {object} CompiledValidatedGraphSchema
 * @property {CompiledNode[]} compiledNodes
 * @property {Map<NodeName, CompiledNode>} headIndex
 * @property {GraphScheme} graphScheme
 * @property {string} graphSchemeString
 */

/**
 * Compile and validate node definitions, building all derived schema objects.
 *
 * Runs all cross-node validators:
 * - validateNoOverlap
 * - validateAcyclic
 * - validateSingleArityPerHead
 * - validateInputArities
 * - validateHiddenReads
 *
 * Then builds headIndex, graphScheme, and graphSchemeString from the validated
 * compiled nodes.
 *
 * @param {Array<NodeDef>} nodeDefs
 * @returns {CompiledValidatedGraphSchema}
 */
function compileValidatedGraphSchema(nodeDefs) {
    const compiledNodes = nodeDefs.map(compileNodeDef);

    validateNoOverlap(compiledNodes);
    validateAcyclic(compiledNodes);
    validateSingleArityPerHead(compiledNodes);
    validateInputArities(compiledNodes);
    validateHiddenReads(compiledNodes);

    const graphScheme = buildGraphSchemeFromNodeDefs(compiledNodes);
    const graphSchemeString = buildGraphSchemeStringFromNodeDefs(compiledNodes);

    /** @type {Map<NodeName, CompiledNode>} */
    const headIndex = new Map();
    for (const compiledNode of compiledNodes) {
        headIndex.set(compiledNode.head, compiledNode);
    }

    return {
        compiledNodes,
        headIndex,
        graphScheme,
        graphSchemeString,
    };
}

/**
 * The merge rule of each node of a compiled schema, by the head of its key: a
 * schema has one node definition per head, and a definition with a merge rule
 * takes no arguments (`validateMergeArity`), so a key with arguments names no
 * node of it and has no rule.
 * @param {Map<NodeName, CompiledNode>} headIndex
 * @returns {import('./journal/merge_contract').MergeOf}
 */
function mergeOfHeadIndex(headIndex) {
    return (nodeKey) => (nodeKey.args.length === 0 ? headIndex.get(nodeKey.head)?.source.merge : undefined);
}

/**
 * The merge rule of each node the node definitions describe.
 * @param {Array<NodeDef>} nodeDefs
 * @returns {import('./journal/merge_contract').MergeOf}
 */
function mergeOfNodeDefs(nodeDefs) {
    return mergeOfHeadIndex(compileValidatedGraphSchema(nodeDefs).headIndex);
}

module.exports = {
    compileValidatedGraphSchema,
    mergeOfHeadIndex,
    mergeOfNodeDefs,
};
