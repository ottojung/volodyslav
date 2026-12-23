/**
 * The real `meta_events` computor, for test graphs whose `meta_events` node
 * reads only `all_events`.
 *
 * Many Journal tests use `meta_events` as a small derived node over
 * `all_events` and are about Journal records, not about deletion. The real
 * node also reads `deleted_entries`; this wrapper hands the real computor an
 * empty `deleted_entries` value, so those graphs keep their one-input shape.
 */

const { computor: realMetaEventsComputor } = require("../src/generators/individual/meta_events/wrapper");

/** @type {import('../src/generators/incremental_graph/database/types').ComputedValue} */
const NO_DELETED_ENTRIES = { type: "deleted_entries", ids: [] };

/**
 * @param {Array<*>} inputs - `[all_events]`.
 * @param {*} oldValue
 * @param {Array<*>} bindings
 * @returns {Promise<*>}
 */
async function metaEventsComputor(inputs, oldValue, bindings) {
    if (inputs.length !== 1) {
        throw new Error("meta_events_test_computor expects exactly one input (all_events)");
    }
    return await realMetaEventsComputor([inputs[0], NO_DELETED_ENTRIES], oldValue, bindings);
}

module.exports = { metaEventsComputor };
