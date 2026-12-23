/**
 * An in-memory grant service speaking the native wire.
 *
 * It answers the same frames vau.place answers, with the same error strings, so the
 * real client and every caller above it run unchanged against it. Tests use it as the
 * `GrantTransport`; the local development server serves it on `POST /_skrynia/`.
 *
 * Faults can be injected per request: a reply lost after the operation committed, a
 * reply lost before it committed, or a `busy` refusal. `snapshot()` and `restore()`
 * model a store rolled back to an older backup.
 */

const { concatBytes, sha256Hex, utf8 } = require("./bytes");
const { PROTOCOL_VERSION, decodeFrame, encodeFrame } = require("./frame");
const { GrantTransportError } = require("./errors");
const m = require("./memory_store_model");

/** @typedef {import('./memory_store_model').ModelState} ModelState */
/** @typedef {import('./memory_store_model').ModelGrant} ModelGrant */
/** @typedef {'lose-reply-after-commit' | 'lose-reply-before-commit' | 'busy' | undefined} Fault */
/** @typedef {(request: { op: string, key: string | undefined }) => Fault} FaultInjector */

/**
 * @param {Record<string, unknown>} header
 * @param {string} name
 * @returns {string}
 */
function text(header, name) {
    const value = header[name];
    if (typeof value !== "string") throw new m.ModelRefusal("invalid_request");
    return value;
}

/**
 * @param {Record<string, unknown>} header
 * @param {string} name
 * @returns {string | undefined}
 */
function optionalText(header, name) {
    const value = header[name];
    if (value === undefined) return undefined;
    if (typeof value !== "string") throw new m.ModelRefusal("invalid_request");
    return value;
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ bytes: number, sha256: string }}
 */
function meta(bytes) {
    return { bytes: bytes.length, sha256: sha256Hex(bytes) };
}

/**
 * Apply one request to `state`. Throws `ModelRefusal` for a refusal.
 * @param {ModelState} state
 * @param {Record<string, unknown>} h
 * @param {Uint8Array} body
 * @returns {{ result: unknown, body: Uint8Array | undefined }}
 */
function apply(state, h, body) {
    const op = text(h, "op");
    if (op === "get" || op === "head") {
        const key = text(h, "key");
        if (!m.validKey(key)) throw new m.ModelRefusal("invalid_key");
        const value = state.objects.get(key);
        if (value === undefined) throw new m.ModelRefusal("object_not_found");
        return { result: meta(value), body: op === "get" ? value : undefined };
    }
    if (op === "create") {
        const key = text(h, "key");
        if (!m.validKey(key)) throw new m.ModelRefusal("invalid_key");
        const grant = authorize(state, text(h, "token"), "create", key);
        if (state.objects.has(key)) throw new m.ModelRefusal("object_exists");
        if (state.directories.has(key) || m.parentsOf(key).some((p) => state.objects.has(p))) {
            throw new m.ModelRefusal("path_conflict");
        }
        m.checkCapacity(state, grant.id, { key, bytes: body.length }, 0);
        for (const parent of m.parentsOf(key)) state.directories.add(parent);
        state.objects.set(key, body.slice());
        return { result: meta(body), body: undefined };
    }
    if (op === "modify" || op === "delete") {
        const key = text(h, "key");
        if (!m.validKey(key)) throw new m.ModelRefusal("invalid_key");
        const grant = authorize(state, text(h, "token"), op, key);
        const expected = optionalText(h, "ifSha256");
        if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected)) throw new m.ModelRefusal("invalid_precondition");
        const current = state.objects.get(key);
        if (current === undefined) throw new m.ModelRefusal("object_not_found");
        if (expected !== undefined && expected !== sha256Hex(current)) throw new m.ModelRefusal("content_mismatch");
        if (op === "delete") {
            state.objects.delete(key);
            return { result: null, body: undefined };
        }
        m.checkCapacity(state, grant.id, { key, bytes: body.length }, 0);
        state.objects.set(key, body.slice());
        return { result: meta(body), body: undefined };
    }
    if (op === "list") return { result: list(state, h), body: undefined };
    if (op === "publish") {
        const key = text(h, "key");
        authorize(state, text(h, "token"), "publish", key);
        const current = state.objects.get(key);
        if (current === undefined) throw new m.ModelRefusal("object_not_found");
        if (text(h, "ifSha256") !== sha256Hex(current)) throw new m.ModelRefusal("content_mismatch");
        state.published.set(key, sha256Hex(current));
        return { result: null, body: undefined };
    }
    return { result: authority(state, op, h), body: undefined };
}

/**
 * @param {ModelState} state
 * @param {string} token
 * @param {string} op
 * @param {string} key
 * @returns {ModelGrant}
 */
function authorize(state, token, op, key) {
    const grant = m.userGrant(state, token);
    if (!grant.operations.includes(op)) throw new m.ModelRefusal("grant_operation_forbidden");
    if (!m.matches(grant.locations, key)) throw new m.ModelRefusal("location_not_authorized");
    return grant;
}

/**
 * @param {ModelState} state
 * @param {Record<string, unknown>} h
 * @returns {{ keys: Array<string>, next?: string }}
 */
function list(state, h) {
    const locations = text(h, "locations");
    const limit = h["limit"] === undefined ? 1000 : h["limit"];
    const after = optionalText(h, "after");
    if (!m.validScope(locations)) throw new m.ModelRefusal("invalid_locations");
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1000 ||
        (after !== undefined && !m.validKey(after))) {
        throw new m.ModelRefusal("invalid_page");
    }
    const grant = m.userGrant(state, text(h, "token"));
    if (!grant.operations.includes("list")) throw new m.ModelRefusal("grant_operation_forbidden");
    if (!m.subset(locations, grant.locations)) throw new m.ModelRefusal("location_not_authorized");
    const keys = [...state.objects.keys()]
        .filter((k) => m.matches(locations, k) && (after === undefined || k > after))
        .sort()
        .slice(0, limit + 1);
    if (keys.length > limit) {
        keys.pop();
        const last = keys[keys.length - 1];
        return last === undefined ? { keys } : { keys, next: last };
    }
    return { keys };
}

/**
 * @param {ModelState} state
 * @param {string} id
 * @param {string} issuer
 * @returns {ModelGrant}
 */
function issuerGrant(state, id, issuer) {
    const grant = state.grants.get(id);
    if (grant === undefined) throw new m.ModelRefusal("grant_not_found");
    if (grant.issuerHash !== m.tokenHash(issuer)) throw new m.ModelRefusal("invalid_grant_issuer_token");
    return grant;
}

/**
 * Delegation, credentials and revocation.
 * @param {ModelState} state
 * @param {string} op
 * @param {Record<string, unknown>} h
 * @returns {unknown}
 */
function authority(state, op, h) {
    if (op === "delegate") {
        const parent = m.userGrant(state, text(h, "token"));
        if (!parent.operations.includes("delegate")) throw new m.ModelRefusal("grant_operation_forbidden");
        const locations = text(h, "locations");
        const operations = h["operations"];
        const maxBytes = h["maxBytes"];
        const maxObjects = h["maxObjects"];
        if (!m.validScope(locations)) throw new m.ModelRefusal("invalid_locations");
        if (!m.subset(locations, parent.locations)) throw new m.ModelRefusal("location_not_authorized");
        if (!Array.isArray(operations) || !operations.every((o) => typeof o === "string" && m.OPERATIONS.includes(o)) ||
            new Set(operations).size !== operations.length) {
            throw new m.ModelRefusal("invalid_operations");
        }
        if (operations.some((o) => !parent.operations.includes(String(o)))) throw new m.ModelRefusal("grant_operation_forbidden");
        if (typeof maxBytes !== "number" || typeof maxObjects !== "number" || maxBytes < 1 || maxObjects < 1 ||
            !Number.isSafeInteger(maxBytes) || !Number.isSafeInteger(maxObjects)) {
            throw new m.ModelRefusal("invalid_grant_limits");
        }
        m.checkCapacity(state, parent.id, undefined, 2048);
        const issuer = m.newCredential();
        const ops = operations.map(String);
        state.grants.set(issuer.id, {
            id: issuer.id, parent: parent.id, locations, operations: ops, maxBytes, maxObjects,
            issuerHash: m.tokenHash(issuer.token), credentials: [],
        });
        return { id: issuer.id, issuerToken: issuer.token, locations, operations: ops, maxBytes, maxObjects };
    }
    if (op === "issueToken") {
        const grant = issuerGrant(state, text(h, "id"), text(h, "token"));
        if (grant.credentials.length > 0) m.checkCapacity(state, grant.id, undefined, 128);
        const credential = m.newCredential();
        grant.credentials.push({ id: credential.id, hash: m.tokenHash(credential.token) });
        return { grantId: grant.id, userId: credential.id, userToken: credential.token };
    }
    if (op === "revokeToken") {
        const grant = issuerGrant(state, text(h, "id"), text(h, "token"));
        const index = grant.credentials.findIndex((c) => c.id === text(h, "userId"));
        if (index < 0) throw new m.ModelRefusal("user_not_found");
        grant.credentials.splice(index, 1);
        return null;
    }
    if (op === "revokeGrant") {
        const grant = issuerGrant(state, text(h, "id"), text(h, "token"));
        for (const child of m.descendants(state, grant.id)) state.grants.delete(child.id);
        return null;
    }
    if (op === "inspect") {
        const grant = m.userGrant(state, text(h, "token"));
        if (grant.id !== text(h, "id")) throw new m.ModelRefusal("invalid_grant_user_token");
        return {
            id: grant.id, parent: grant.parent ?? null, locations: grant.locations, operations: grant.operations,
            maxBytes: grant.maxBytes ?? null, maxObjects: grant.maxObjects ?? null,
            userCount: grant.credentials.length, usage: m.usage(state, grant, undefined),
        };
    }
    throw new m.ModelRefusal("invalid_request");
}

/**
 * @param {{ faults?: FaultInjector }} [options]
 */
function makeMemoryGrantStore(options = {}) {
    /** @type {ModelState} */
    let state = m.emptyState();
    const root = m.newCredential();
    const rootUser = m.newCredential();
    state.grants.set(root.id, {
        id: root.id, parent: undefined, locations: "*", operations: [...m.OPERATIONS],
        maxBytes: undefined, maxObjects: undefined, issuerHash: m.tokenHash(root.token),
        credentials: [{ id: rootUser.id, hash: m.tokenHash(rootUser.token) }],
    });
    /** @type {FaultInjector | undefined} */
    let faults = options.faults;
    let requests = 0;

    /**
     * Answer one native request body (program id ++ frame).
     * @param {Uint8Array} requestBody
     * @returns {Uint8Array}
     */
    function handle(requestBody) {
        requests += 1;
        const { header, body } = decodeFrame(requestBody.subarray(32));
        const op = typeof header["op"] === "string" ? header["op"] : "";
        const key = typeof header["key"] === "string" ? header["key"] : undefined;
        const fault = faults === undefined ? undefined : faults({ op, key });
        if (fault === "busy") return encodeFrame({ v: PROTOCOL_VERSION, ok: false, error: "busy" }, undefined);
        if (fault === "lose-reply-before-commit") throw new GrantTransportError("injected: reply lost before commit");
        /** @type {Uint8Array} */
        let reply;
        try {
            const outcome = apply(state, header, body);
            reply = encodeFrame({ v: PROTOCOL_VERSION, ok: true, result: outcome.result }, outcome.body);
        } catch (error) {
            if (!m.isModelRefusal(error)) throw error;
            reply = encodeFrame({ v: PROTOCOL_VERSION, ok: false, error: error.code }, undefined);
        }
        if (fault === "lose-reply-after-commit") throw new GrantTransportError("injected: reply lost after commit");
        return reply;
    }

    return {
        rootUserToken: rootUser.token,
        rootIssuerToken: root.token,
        rootGrantId: root.id,
        handle,
        /** @type {import('./client').GrantTransport} */
        transport: {
            async post(_endpoint, requestBody) {
                // A copy, so a caller mutating its buffer later cannot change what was sent.
                return handle(concatBytes([requestBody]));
            },
        },
        /** @param {FaultInjector | undefined} injector */
        setFaults(injector) { faults = injector; },
        requestCount() { return requests; },
        /** @returns {ModelState} */
        snapshot() { return m.copyState(state); },
        /** @param {ModelState} saved */
        restore(saved) { state = m.copyState(saved); },
        /**
         * Direct access for test setup and assertions.
         * @param {string} key
         * @returns {Uint8Array | undefined}
         */
        peek(key) { return state.objects.get(key); },
        /** @returns {Array<string>} */
        keys() { return [...state.objects.keys()].sort(); },
        /**
         * @param {string} key
         * @param {string} value
         */
        poke(key, value) {
            for (const parent of m.parentsOf(key)) state.directories.add(parent);
            state.objects.set(key, utf8(value));
        },
        /** @param {string} key */
        drop(key) { state.objects.delete(key); },
        /** @returns {Map<string, string>} */
        published() { return new Map(state.published); },
    };
}

/** @typedef {ReturnType<typeof makeMemoryGrantStore>} MemoryGrantStore */

module.exports = {
    makeMemoryGrantStore,
};
