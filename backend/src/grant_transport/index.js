/**
 * The network capability of the Skrynia transport: POST bytes to the grant endpoint and
 * read the complete reply. Any failure to receive a complete `200` reply is thrown, and
 * the grant client treats it as an unknown outcome.
 */

const { GrantTransportError, ownBuffer } = require("../skrynia");

/** @typedef {import('../skrynia').GrantTransport} GrantTransport */

/** A request that receives no complete reply within this time has an unknown outcome. */
const REQUEST_TIMEOUT_MS = 60000;

/**
 * @returns {GrantTransport}
 */
function make() {
    return {
        async post(endpoint, body) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
            try {
                const response = await fetch(endpoint, {
                    method: "POST",
                    headers: { "Content-Type": "application/octet-stream" },
                    body: ownBuffer(body),
                    cache: "no-store",
                    credentials: "omit",
                    redirect: "error",
                    signal: controller.signal,
                });
                if (response.status !== 200) {
                    throw new GrantTransportError(`grant endpoint answered ${response.status}`);
                }
                return new Uint8Array(await response.arrayBuffer());
            } catch (error) {
                if (error instanceof GrantTransportError) throw error;
                throw new GrantTransportError(error instanceof Error ? error.message : String(error));
            } finally {
                clearTimeout(timer);
            }
        },
        // A browser knows when it has no network; Node has no such flag and answers true.
        reachable() {
            return globalThis.navigator?.onLine !== false;
        },
    };
}

module.exports = {
    make,
};
