/**
 * The answer a route gives when what it was asked for is kept on vau.place only and
 * vau.place cannot be reached now (`docs/specs/skrynia-local-storage-limit.md`, "Reads
 * outside a pull"). The page shows a short message and asks again once it is online.
 */

const { isNeedsVauPlaceError } = require("../generators");

/** What the page is told; `needsVauPlace` lets it tell this answer from other failures. */
const NEEDS_VAU_PLACE_MESSAGE = "This needs vau.place, which cannot be reached now.";

/**
 * Answer 503 with `needsVauPlace` when `error` says the request needs vau.place.
 * @param {import('express').Response} res
 * @param {unknown} error
 * @returns {boolean} - Whether it answered.
 */
function answerNeedsVauPlace(res, error) {
    if (!isNeedsVauPlaceError(error) || res.headersSent) {
        return false;
    }
    res.status(503).json({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });
    return true;
}

module.exports = {
    NEEDS_VAU_PLACE_MESSAGE,
    answerNeedsVauPlace,
};
