/**
 * Route that serves the event log assets directory as static files.
 * Assets are accessible at /api/assets/<relative-path>.
 *
 * On the Skrynia transport a file another device captured is downloaded from the
 * store the first time it is asked for (`docs/specs/skrynia-media.md`).
 */

const express = require("express");
const { skryniaSync } = require("../generators");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * Creates a router that serves the event log assets directory as static files.
 * @param {Capabilities} capabilities
 * @returns {express.Router}
 */
function makeRouter(capabilities) {
    const router = express.Router();
    const assetsDir = capabilities.environment.eventLogAssetsDirectory();
    router.use("/assets", async (req, _res, next) => {
        try {
            if (await skryniaSync.isSkryniaTransportSelected(capabilities)) {
                await skryniaSync.fetchMissingMedia(capabilities, req.path);
            }
        } catch (error) {
            capabilities.logger.logWarning({ path: req.path, error }, "Could not fetch a media file from vau.place");
        }
        next();
    });
    router.use("/assets", express.static(assetsDir));
    return router;
}

module.exports = { makeRouter };
