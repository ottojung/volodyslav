/**
 * Type definitions for IncrementalGraph.
 */

/** @typedef {import('../../event').Event} Event */
/** @typedef {import('./database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('./database/types').ComputedValue} ComputedValue */
/** @typedef {import('./database/types').Freshness} Freshness */
/** @typedef {import('./unchanged').Unchanged} Unchanged */

/**
 * Serializable value type for bindings in incremental graph.
 * @typedef {import('./recursive_types').ConstValue} ConstValue
 */

/**
 * Capabilities needed for IncrementalGraph operations
 * @typedef {object} IncrementalGraphCapabilities
 * @property {import('../../sleeper').SleepCapability} sleeper - A sleeper instance for mutex operations
 * @property {import('../../datetime').Datetime} datetime - Datetime utilities for timestamp recording
 */

/**
 * A computor function for node definitions.
 * Receives inputs, optional old value, and positional bindings array.
 * Bindings are matched to argument positions by position (not by variable name).
 * Each binding must be a ConstValue (JSON-serializable primitives, arrays, or records).
 *
 * @typedef {(
 *     inputs: Array<ComputedValue>,
 *     oldValue: ComputedValue | undefined,
 *     bindings: Array<ConstValue>
 * ) => Promise<ComputedValue | Unchanged>} NodeDefComputor
 */

/**
 * @typedef {import('./database/types').Version} Version
 */

/**
 * Simpler computor without bindings parameter (used for concrete instantiated nodes).
 *
 * @typedef {(
 *     inputs: Array<ComputedValue>,
 *     oldValue: ComputedValue | undefined
 * ) => Promise<ComputedValue | Unchanged>} ConcreteNodeComputor
 */

/**
 * An expression string pattern used in node definitions.
 * @typedef {import('./database/types').SchemaPattern} SchemaPattern
 */

/**
 * A serialized node key string for storage.
 * @typedef {import('./database/types').NodeKeyString} NodeKeyString
 */

/**
 * Stable identifier used for persisted IncrementalGraph state.
 * @typedef {import('./database/types').NodeIdentifier} NodeIdentifier
 */

/**
 * The head/functor part of SchemaPattern.
 * @typedef {import('./database/types').NodeName} NodeName
 */

/**
 * A concrete node definition with resolved inputs and output.
 * Used for runtime instantiations of pattern nodes.
 * @typedef {object} ConcreteNode
 * @property {NodeKeyString} output - Concrete output semantic node key
 * @property {Array<NodeKeyString>} inputs - Array of concrete input semantic node keys
 * @property {ConcreteNodeComputor} computor - Function that computes the output from inputs and old value
 */

/**
 * A concrete node definition enriched with identifiers for one operation.
 * Input identifiers are not pre-allocated; callers resolve them post-pull
 * via lookupNodeIdentifier(tx, inputKey).
 * @typedef {object} ResolvedConcreteNode
 * @property {NodeKeyString} outputKey - Concrete output semantic node key (used for messages).
 * @property {Array<NodeKeyString>} inputKeys - Concrete input semantic node keys used for recursive pulls.
 * @property {NodeIdentifier} outputIdentifier - Persisted identifier of the output node.
 * @property {ConcreteNodeComputor} computor - Function that computes the output from inputs and old value.
 * @property {boolean} alreadyMaterialized - True when the output identifier existed before the pull transaction.
 * @property {'compared' | 'ignored' | undefined} oldValueUse - How the computor uses its old value (`NodeDef.oldValueUse`).
 */

/**
 * Status returned after recomputing a node value.
 * - 'changed': Value was recomputed and differs from old value
 * - 'unchanged': Value was recomputed but equals old value
 * - 'cached': Value was not recomputed, returned from cache
 * @typedef {'changed' | 'unchanged' | 'cached'} RecomputeStatus
 */

/**
 * Result of a recompute operation.
 * @typedef {object} RecomputeResult
 * @property {ComputedValue} value - The computed or cached value
 * @property {RecomputeStatus} status - Status of the operation
 */

/**
 * Inspection freshness status for a materialized node; `undefined` means no materialization exists.
 * @typedef {'up-to-date' | 'potentially-outdated' | undefined} FreshnessStatus
 */

/**
 * Unified node definition.
 *
 * Note:
 * This does not use nominal types, ie SchemaPattern, because this is user input.
 * The output and inputs can be any strings, not necessarily valid patterns.
 *
 * @typedef {object} NodeDef
 * @property {string} output - Pattern or exact key (e.g., "event_context(e)" or 'status("active")')
 * @property {Array<string>} inputs - Pattern dependencies
 * @property {NodeDefComputor} computor - Function that computes the output from inputs, old value, and typed bindings
 * @property {boolean} isDeterministic - Whether the computor is deterministic (same inputs always produce same output)
 * @property {boolean} hasSideEffects - Whether the computor has side effects (performs actions beyond computing the return value)
 * @property {Array<string>} [hiddenReads] - The nodes the computor reads besides its inputs, each a node of
 *   the schema that takes no arguments (calories reads the ontology). A pull fetches their dropped
 *   values before it takes the graph lock (`docs/specs/skrynia-local-storage-limit.md`, "Fetching
 *   without holding the graph lock").
 * @property {'compared' | 'ignored'} [oldValueUse] - How the computor uses its old value: `compared`
 *   when only to return Unchanged exactly when its new value would be stored as the same text,
 *   `ignored` when not at all. An `ignored` computor is always given no old value, and a `compared`
 *   one none whose bytes are dropped: the pull then compares hashes instead of fetching. Absent, the
 *   computor may use the old value in any way, and it is fetched when dropped.
 * @property {import('./journal/merge_contract').NodeMerge<ComputedValue>} [merge] - The node's merge rule, for a
 *   node that is written as changes (`IncrementalGraph.merge`) rather than whole values. Its value is
 *   what the rule makes of every change it has received (`journal/merge_contract.js`).
 */

/**
 * @typedef {import('./expr').ParsedExpr} ParsedExpr
 */

/**
 * Compiled node with cached metaArray<data> for efficient matching and instantiation.
 * @typedef {object} CompiledNode
 * @property {NodeDef} source - The original node definition
 * @property {ParsedExpr} outputExpr - Parsed output expression
 * @property {SchemaPattern} canonicalOutput - Canonical form of output
 * @property {Array<ParsedExpr>} inputExprs - Parsed input expressions
 * @property {Array<SchemaPattern>} canonicalInputs - Canonical forms of inputs
 * @property {NodeName} head - Head/name of the output expression
 * @property {number} arity - Number of arguments in output
 * @property {boolean} isPattern - True if output contains variables (identifiers)
 * @property {Map<string, Array<number>>} repeatedVarPositions - Map from variable name to positions where it appears
 * @property {Set<string>} varsUsedInInputs - Variables used in any input pattern
 */

module.exports = {};
