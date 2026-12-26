/**
 * What the page shows when a version update must fetch data that only vau.place holds
 * (a codec that rewrites records fetches every dropped Journal range once) and vau.place
 * cannot be reached (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild
 * and reset").
 */

const { isNeedsVauPlaceError, makeNeedsVauPlaceError } = require("../../missing_data");

/** The update has not started, and starts at the next open that is online. */
const UPDATE_NEEDS_VAU_PLACE_MESSAGE = "This update needs vau.place once, which cannot be reached now. " +
    "It starts again once this browser is online.";

/**
 * Run an update, giving a refusal for want of vau.place the update's own words.
 * @template T
 * @param {() => Promise<T>} update
 * @returns {Promise<T>}
 */
async function withUpdateWording(update) {
    try {
        return await update();
    } catch (error) {
        if (isNeedsVauPlaceError(error)) throw makeNeedsVauPlaceError(error.missing, error, UPDATE_NEEDS_VAU_PLACE_MESSAGE);
        throw error;
    }
}

module.exports = {
    UPDATE_NEEDS_VAU_PLACE_MESSAGE,
    withUpdateWording,
};
