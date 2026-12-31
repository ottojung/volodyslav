/**
 * The answer a route gives when what it was asked for is kept on vau.place only and
 * vau.place cannot be reached now (`docs/specs/skrynia-local-storage-limit.md`, "Reads
 * outside a pull"), or when it needed vau.place for another reason and got no answer,
 * as a browser's first start does while it loads the diary a restore link brings
 * (`docs/specs/skrynia-browser-runtime.md`, "A join or a restore link"). The page shows
 * a short message and asks again once it is online.
 */

const { isNeedsVauPlaceError, skryniaSync } = require("../generators");

/** What the page is told; `needsVauPlace` lets it tell this answer from other failures. */
const NEEDS_VAU_PLACE_MESSAGE = "This needs vau.place, which cannot be reached now.";

/** How deep a chain of causes is followed. */
const MAX_CAUSES = 8;

/**
 * Whether `error`, or an error it was caused by, is a call to vau.place that got no
 * answer (`isUnreachableError`).
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnanswered(error) {
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
        if (skryniaSync.isUnreachableError(current)) return true;
        if (current === null || typeof current !== "object") return false;
        current = "cause" in current ? current.cause : undefined;
    }
    return false;
}

/**
 * Answer 503 with `needsVauPlace` when `error` says the request needs vau.place, or is a
 * call to vau.place that got no answer. When the operation that needed vau.place has
 * words of its own (an update that must fetch once, `interface/update_wording.js`), they
 * are sent as `error` with `ownWords`, and the page shows them in place of its own
 * message.
 * @param {import('express').Response} res
 * @param {unknown} error
 * @returns {boolean} - Whether it answered.
 */
function answerNeedsVauPlace(res, error) {
    if (res.headersSent) {
        return false;
    }
    if (isNeedsVauPlaceError(error)) {
        const ownWords = error.ownWords;
        res.status(503).json(ownWords === undefined
            ? { error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true }
            : { error: ownWords, needsVauPlace: true, ownWords: true });
        return true;
    }
    if (!isUnanswered(error)) {
        return false;
    }
    res.status(503).json({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });
    return true;
}

module.exports = {
    NEEDS_VAU_PLACE_MESSAGE,
    answerNeedsVauPlace,
};
