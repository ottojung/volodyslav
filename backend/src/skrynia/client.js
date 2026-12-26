/**
 * A client of the shared grant service over its native wire, version 1.
 *
 * Every Volodyslav write to vau.place goes through these operations and nothing else:
 * the app adds no program, provider or operation of its own ("the whole app is based
 * on the Skrynia grants interface, no custom modules"). The semantics follow the
 * shared browser client in skrynia-apps `grant-service/client/client.mjs`:
 * - a request is `program id (32 bytes) ++ frame`, POSTed to the opaque endpoint;
 * - the complete response frame is the acknowledgement;
 * - a complete `busy` frame is a definitive "did not commit" and is retried with
 *   bounded exponential backoff;
 * - any transport failure or malformed reply is an unknown outcome and is never
 *   replayed here;
 * - object acknowledgements are checked against the bytes sent or received.
 */

const { concatBytes, hexToBytes, sha256Hex } = require("./bytes");
const { PROTOCOL_VERSION, decodeFrame, encodeFrame } = require("./frame");
const { GrantRefusedError, GrantUnknownOutcomeError } = require("./errors");

/**
 * The one network capability the transport needs: POST bytes, receive bytes.
 * `post` throws when no complete 200 reply was received.
 * @typedef {object} GrantTransport
 * @property {(endpoint: string, body: Uint8Array) => Promise<Uint8Array>} post
 * @property {() => boolean} [reachable] - False when the network is known to be down; absent when
 *   the transport cannot tell. Nothing is sent: a `true` only means no failure is known.
 */

/**
 * @typedef {object} GrantClientConfig
 * @property {GrantTransport} transport
 * @property {string} endpoint - e.g. `https://vau.place/_skrynia/`.
 * @property {string} programId - The grant service's 64-hex program id.
 * @property {(ms: number) => Promise<void>} wait - Used only between `busy` retries.
 */

/** @typedef {{ bytes: number, sha256: string }} ObjectMeta */
/** @typedef {{ meta: ObjectMeta, value: Uint8Array }} GrantObject */
/** @typedef {{ keys: Array<string>, next: string | undefined }} ListPage */

const BUSY_RETRY_BASE_MS = 25;
const BUSY_RETRY_CAP_MS = 500;
const BUSY_RETRY_BUDGET_MS = 30000;

/**
 * @param {unknown} value
 * @returns {ObjectMeta | undefined}
 */
function asObjectMeta(value) {
    if (value === null || typeof value !== "object") return undefined;
    const bytes = "bytes" in value ? value.bytes : undefined;
    const sha256 = "sha256" in value ? value.sha256 : undefined;
    if (typeof bytes !== "number" || typeof sha256 !== "string") return undefined;
    return { bytes, sha256 };
}

/**
 * @param {GrantClientConfig} config
 */
function makeGrantClient(config) {
    const program = hexToBytes(config.programId);
    if (program.length !== 32) {
        throw new Error("grant program id must be 64 hex characters");
    }

    /**
     * One operation, with `busy` retries.
     * @param {Record<string, unknown>} header
     * @param {Uint8Array | undefined} body
     * @returns {Promise<{ result: unknown, body: Uint8Array }>}
     */
    async function call(header, body) {
        const op = String(header["op"]);
        const key = typeof header["key"] === "string" ? header["key"] : undefined;
        const frame = encodeFrame({ v: PROTOCOL_VERSION, ...header }, body);
        let waited = 0;
        for (let attempt = 0; ; attempt += 1) {
            /** @type {Uint8Array} */
            let raw;
            try {
                raw = await config.transport.post(config.endpoint, concatBytes([program, frame]));
            } catch (error) {
                throw new GrantUnknownOutcomeError(op, key, error instanceof Error ? error.message : String(error));
            }
            /** @type {{ header: Record<string, unknown>, body: Uint8Array }} */
            let reply;
            try {
                reply = decodeFrame(raw);
            } catch (error) {
                throw new GrantUnknownOutcomeError(op, key, error instanceof Error ? error.message : String(error));
            }
            if (reply.header["ok"] === true) {
                if (!("result" in reply.header)) {
                    throw new GrantUnknownOutcomeError(op, key, "reply has no result");
                }
                if (op !== "get" && reply.body.length !== 0) {
                    throw new GrantUnknownOutcomeError(op, key, "reply has unexpected bytes");
                }
                return { result: reply.header["result"], body: reply.body };
            }
            const code = reply.header["error"];
            if (reply.header["ok"] !== false || typeof code !== "string" || !/^[a-z][a-z0-9_]*$/.test(code)) {
                throw new GrantUnknownOutcomeError(op, key, "malformed error reply");
            }
            if (code === "busy") {
                const delay = Math.min(BUSY_RETRY_BASE_MS * 2 ** Math.min(attempt, 10), BUSY_RETRY_CAP_MS);
                if (waited + delay <= BUSY_RETRY_BUDGET_MS) {
                    waited += delay;
                    await config.wait(delay);
                    continue;
                }
            }
            throw new GrantRefusedError(code, op, key);
        }
    }

    /**
     * @param {string} op
     * @param {string} key
     * @param {unknown} result
     * @param {Uint8Array} expected
     * @returns {ObjectMeta}
     */
    function checkedAck(op, key, result, expected) {
        const meta = asObjectMeta(result);
        if (meta === undefined || meta.bytes !== expected.length || meta.sha256 !== sha256Hex(expected)) {
            throw new GrantUnknownOutcomeError(op, key, "object acknowledgement does not match");
        }
        return meta;
    }

    return {
        /**
         * @param {string} key
         * @returns {Promise<GrantObject>}
         */
        async get(key) {
            const reply = await call({ op: "get", key }, undefined);
            const meta = checkedAck("get", key, reply.result, reply.body);
            return { meta, value: reply.body };
        },
        /**
         * @param {string} key
         * @returns {Promise<ObjectMeta>}
         */
        async head(key) {
            const reply = await call({ op: "head", key }, undefined);
            const meta = asObjectMeta(reply.result);
            if (meta === undefined) throw new GrantUnknownOutcomeError("head", key, "malformed metadata");
            return meta;
        },
        /**
         * @param {string} token
         * @param {string} key
         * @param {Uint8Array} value
         * @returns {Promise<ObjectMeta>}
         */
        async create(token, key, value) {
            const reply = await call({ op: "create", token, key }, value);
            return checkedAck("create", key, reply.result, value);
        },
        /**
         * @param {string} token
         * @param {string} key
         * @param {Uint8Array} value
         * @param {string | undefined} ifSha256
         * @returns {Promise<ObjectMeta>}
         */
        async modify(token, key, value, ifSha256) {
            const header = ifSha256 === undefined ? { op: "modify", token, key } : { op: "modify", token, key, ifSha256 };
            const reply = await call(header, value);
            return checkedAck("modify", key, reply.result, value);
        },
        /**
         * @param {string} token
         * @param {string} key
         * @param {string | undefined} ifSha256
         * @returns {Promise<void>}
         */
        async delete(token, key, ifSha256) {
            const header = ifSha256 === undefined ? { op: "delete", token, key } : { op: "delete", token, key, ifSha256 };
            await call(header, undefined);
        },
        /**
         * @param {string} token
         * @param {string} locations
         * @param {string | undefined} after
         * @returns {Promise<ListPage>}
         */
        async list(token, locations, after) {
            const header = after === undefined
                ? { op: "list", token, locations, limit: 1000 }
                : { op: "list", token, locations, limit: 1000, after };
            const reply = await call(header, undefined);
            const result = reply.result;
            const keys = result !== null && typeof result === "object" && "keys" in result ? result.keys : undefined;
            const next = result !== null && typeof result === "object" && "next" in result ? result.next : undefined;
            if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string") ||
                (next !== undefined && next !== null && typeof next !== "string")) {
                throw new GrantUnknownOutcomeError("list", locations, "malformed page");
            }
            return { keys: keys.map(String), next: typeof next === "string" ? next : undefined };
        },
        /**
         * Any other operation of the protocol (delegate, issueToken, revokeToken,
         * revokeGrant, inspect, publish). Its result is returned unchecked.
         * @param {string} op
         * @param {Record<string, unknown>} fields
         * @returns {Promise<unknown>}
         */
        async operation(op, fields) {
            const reply = await call({ op, ...fields }, undefined);
            return reply.result;
        },
    };
}

/** @typedef {ReturnType<typeof makeGrantClient>} GrantClient */

/**
 * Every key under `locations`, across pages.
 * @param {GrantClient} client
 * @param {string} token
 * @param {string} locations
 * @returns {Promise<Array<string>>}
 */
async function listAll(client, token, locations) {
    /** @type {Array<string>} */
    const keys = [];
    /** @type {string | undefined} */
    let after = undefined;
    for (;;) {
        const page = await client.list(token, locations, after);
        keys.push(...page.keys);
        if (page.next === undefined) return keys;
        after = page.next;
    }
}

module.exports = {
    listAll,
    makeGrantClient,
};
