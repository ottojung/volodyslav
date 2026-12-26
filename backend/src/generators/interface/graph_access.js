/**
 * Who may use the interface's open graph, and when it may be replaced.
 *
 * A synchronization closes the open database and opens another one, so a graph
 * object is only good until the next synchronization. Every operation of the
 * interface therefore obtains the graph after it has entered `withGraph`, and
 * keeps it no longer than that. An operation which arrives while a
 * synchronization is waiting or running waits for it, and then runs once,
 * against the graph the synchronization opened. A synchronization waits for the
 * operations already using the graph, so an operation of several steps, such as
 * invalidating a node and pulling it, is never split by one.
 *
 * Acquisition order: graph access, then the graph's own locks
 * (`incremental_graph/lock.js`). A computor runs inside a pull, which already
 * holds both, so it must not enter `withGraph` again: a synchronization waiting
 * between the two would wait for the pull, and the pull for the synchronization.
 */

const { makeUniqueFunctor } = require("../../unique_functor");

/** @typedef {import('./types').GeneratorsCapabilities} GeneratorsCapabilities */
/** @typedef {import('../incremental_graph').IncrementalGraph} IncrementalGraph */

/**
 * @typedef {object} GraphAccess
 * @property {() => GeneratorsCapabilities} _getCapabilities
 * @property {() => Promise<IncrementalGraph>} ensureInitialized
 */

const GRAPH_ACCESS_KEY = makeUniqueFunctor("generators-interface-graph-access").instantiate([]);

const MODE_USE = "use";
const MODE_REPLACE = "replace";

/**
 * Run one operation against the interface's open graph, opening it first if needed.
 * Any number of operations may use the graph at once.
 *
 * An operation that reads a dropped value outside a pull is run again once the value is
 * fetched, with the graph's own locks let go and the graph kept open
 * (`incremental_graph/missing_data.js`); offline it fails with `NeedsVauPlaceError`.
 * @template T
 * @param {GraphAccess} interfaceInstance
 * @param {(graph: IncrementalGraph) => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withGraph(interfaceInstance, procedure) {
    return await interfaceInstance._getCapabilities().sleeper.withModeMutex(
        GRAPH_ACCESS_KEY,
        MODE_USE,
        async () => {
            const graph = await interfaceInstance.ensureInitialized();
            return await graph.withMissingData(() => procedure(graph));
        }
    );
}

/**
 * Run a procedure which closes the interface's graph and opens another one, while
 * no operation uses it.
 * @template T
 * @param {{ _getCapabilities: () => GeneratorsCapabilities }} interfaceInstance
 * @param {() => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function whileReplacingGraph(interfaceInstance, procedure) {
    return await interfaceInstance._getCapabilities().sleeper.withModeMutex(
        GRAPH_ACCESS_KEY,
        MODE_REPLACE,
        procedure
    );
}

module.exports = {
    withGraph,
    whileReplacingGraph,
};
