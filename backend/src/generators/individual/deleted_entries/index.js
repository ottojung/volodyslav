/**
 * Individual deleted_entries module.
 * Provides the computor for the deleted_entries graph node, which holds the ids
 * of the entries the user has deleted, and the helpers its dependents use to
 * leave those entries out.
 */

const { makeBox, makeComputor, canonicalIds } = require("./wrapper");
const { deletedIdsOf, visibleEvents } = require("./visible");

module.exports = {
    makeBox,
    makeComputor,
    canonicalIds,
    deletedIdsOf,
    visibleEvents,
};
