/**
 * The devices of this installation's folder on vau.place
 * (`docs/specs/skrynia-grants-and-devices.md`). Only on the Skrynia transport; adding
 * and removing devices only on an owner device.
 *
 * - GET    /devices        → { owner, devices: [{ device, label, self, cache }] }
 * - POST   /devices        { label, appUrl, owner?, restoreFrom?, browser? } → { link, device, expires, cacheRefused }
 *   (`browser` is true unless it is `false`: a link for a computer running Node gets no cache folder)
 * - POST   /devices/:name/cache → 204: give a browser that joined without one its cache folder
 * - DELETE /devices/:name  → 204
 */

const express = require("express");
const { skryniaSync } = require("../generators");

/** @typedef {import('../capabilities/root').Capabilities} Capabilities */

/**
 * @param {Capabilities} capabilities
 * @param {import('express').Response} res
 * @param {() => Promise<void>} procedure
 */
async function answer(capabilities, res, procedure) {
    try {
        if (!await skryniaSync.isSkryniaTransportSelected(capabilities)) {
            res.status(409).json({ error: "This installation does not synchronize through vau.place." });
            return;
        }
        await procedure();
    } catch (error) {
        if (skryniaSync.deviceAdmin.isDeviceAdminError(error)) {
            res.status(400).json({ error: error.message });
            return;
        }
        capabilities.logger.logError({ error }, "Device request failed");
        res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
}

/**
 * @param {Capabilities} capabilities
 * @returns {express.Router}
 */
function makeRouter(capabilities) {
    const router = express.Router();
    router.get("/devices", async (_req, res) => {
        await answer(capabilities, res, async () => {
            res.json(await skryniaSync.deviceAdmin.listDevices(capabilities));
        });
    });
    router.post("/devices", express.json(), async (req, res) => {
        await answer(capabilities, res, async () => {
            const body = req.body ?? {};
            const label = typeof body.label === "string" ? body.label : "";
            const appUrl = typeof body.appUrl === "string" ? body.appUrl : "";
            if (!/^https?:\/\//.test(appUrl)) {
                res.status(400).json({ error: "appUrl must be the app's address" });
                return;
            }
            const restoreFrom = typeof body.restoreFrom === "string" && body.restoreFrom !== "" ? body.restoreFrom : undefined;
            res.status(201).json(await skryniaSync.deviceAdmin.addDevice(capabilities, {
                appUrl, label, owner: body.owner === true, restoreFrom, browser: body.browser !== false,
            }));
        });
    });
    router.post("/devices/:name/cache", async (req, res) => {
        await answer(capabilities, res, async () => {
            await skryniaSync.deviceAdmin.addCacheFolder(capabilities, String(req.params["name"]));
            res.sendStatus(204);
        });
    });
    router.delete("/devices/:name", async (req, res) => {
        await answer(capabilities, res, async () => {
            await skryniaSync.deviceAdmin.removeDevice(capabilities, String(req.params["name"]));
            res.sendStatus(204);
        });
    });
    return router;
}

module.exports = { makeRouter };
