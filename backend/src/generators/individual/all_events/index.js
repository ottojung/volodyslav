/**
 * Individual all_events module.
 * Provides the computor and the merge rule of the all_events graph node.
 */

const { computor } = require("./wrapper");
const { merge } = require("./merge");

module.exports = {
    computor,
    merge,
};
