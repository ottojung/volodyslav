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
const { skryniaSync } = require("../generators");
const skrynia = require("../skrynia");
const { NEEDS_VAU_PLACE_MESSAGE } = require("./needs_vau_place");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * Whether the file an assets path names is on this device with its contents dropped.
 * @param {Capabilities} capabilities
 * @param {string} relativePath
 * @returns {Promise<boolean>}
 */
async function isDropped(capabilities, relativePath) {
    const item = skryniaSync.mediaItemOfPath(relativePath);
    if (item === undefined) return false;
    return await capabilities.mediaLibrary.droppedContents?.(item) !== undefined;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnreachable(error) {
    return skrynia.isGrantTransportError(error) || skrynia.isGrantUnknownOutcomeError(error);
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
        try {
            if (await skryniaSync.isSkryniaTransportSelected(capabilities)) {
                if (capabilities.grantTransport.reachable?.() === false && await isDropped(capabilities, req.path)) {
                    res.status(503).json({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });
                    return;
                }
                await skryniaSync.fetchMissingMedia(capabilities, req.path);
            }
        } catch (error) {
            if (await isDropped(capabilities, req.path)) {
                if (isUnreachable(error)) {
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
