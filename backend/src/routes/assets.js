/**
 * Route that serves the event log assets directory as static files.
 * Assets are accessible at /api/assets/<relative-path>.
 *
 * On the Skrynia transport a file another device captured is downloaded from the
 * store the first time it is asked for (`docs/specs/skrynia-media.md`), and a file
 * whose contents this browser dropped is fetched back from the store before it is
 * served (`docs/specs/skrynia-local-storage-limit.md`, "Media"). When that needs
 * vau.place and vau.place cannot be reached, the answer is 503 with `needsVauPlace`,
 * which the page shows in place of the photo or recording.
 */

const express = require("express");
const { skryniaSync, valueCache } = require("../generators");
const { mediaItemPath } = require("../media_library");
const { NEEDS_VAU_PLACE_MESSAGE } = require("./needs_vau_place");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * Whether an assets path is not valid percent-encoding, so it names no file. A segment
 * that decodes to a `/` or `\` names no media item either (`mediaItemOfPath`), so it
 * is never fetched from vau.place, and the static files answer it as before.
 * @param {string} requestPath
 * @returns {boolean}
 */
function isMalformedPath(requestPath) {
    try {
        decodeURIComponent(requestPath);
        return false;
    } catch {
        return true;
    }
}

/**
 * Call `release` once the response is sent or abandoned: the browser's express answers
 * `onFinish`, Node's emits `finish` or `close`.
 * @param {express.Response} res
 * @param {() => void} release
 */
function releaseWhenSent(res, release) {
    const onFinish = Reflect.get(res, "onFinish");
    if (typeof onFinish === "function") {
        Reflect.apply(onFinish, res, [release]);
        return;
    }
    res.once("finish", release);
    res.once("close", release);
}

/**
 * Creates a router that serves the event log assets directory as static files.
 * @param {Capabilities} capabilities
 * @returns {express.Router}
 */
function makeRouter(capabilities) {
    const router = express.Router();
    const assetsDir = capabilities.environment.eventLogAssetsDirectory();
    router.use("/assets", async (req, res, next) => {
        if (isMalformedPath(req.path)) {
            res.status(400).json({ error: "This is not the path of a file." });
            return;
        }
        const item = skryniaSync.mediaItemOfPath(req.path);
        /** @type {boolean} */
        let dropped = false;
        try {
            if (item !== undefined && await skryniaSync.isSkryniaTransportSelected(capabilities)) {
                const contents = await capabilities.mediaLibrary.droppedContents?.(item);
                dropped = contents !== undefined;
                // Pinned until the response is sent, so no drop pass drops the contents
                // again between their fetch and the read that serves them.
                if (contents !== undefined) releaseWhenSent(res, valueCache.pinCacheItem(contents.sha256));
                if (dropped && capabilities.grantTransport.reachable?.() === false) {
                    res.status(503).json({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });
                    return;
                }
                // Dropped contents come back pinned and under the exclusive lock, like a
                // pull's fetch; a file another device captured is downloaded and kept.
                if (dropped) await valueCache.fetchMediaContents(capabilities, mediaItemPath(assetsDir, item));
                else await skryniaSync.fetchMissingMedia(capabilities, req.path);
                valueCache.noteMediaUse(capabilities, item);
            }
        } catch (error) {
            if (dropped) {
                if (skryniaSync.isUnreachableError(error)) {
                    res.status(503).json({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });
                } else {
                    capabilities.logger.logError({ path: req.path, error }, "Could not fetch a dropped media file back from vau.place");
                    res.status(502).json({ error: "This file could not be read back from vau.place." });
                }
                return;
            }
            capabilities.logger.logWarning({ path: req.path, error }, "Could not fetch a media file from vau.place");
        }
        next();
    });
    router.use("/assets", express.static(assetsDir));
    return router;
}

module.exports = { makeRouter };
