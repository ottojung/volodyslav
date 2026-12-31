/**
 * The grant service's object and authority rules, in memory.
 *
 * This follows skrynia-apps `grant-service/model` (scope.rs, store.rs, authority.rs,
 * quota.rs): key grammar, exact and prefix scopes, path conflicts, directories that
 * stay directories, `ifSha256` preconditions, list paging, delegation within the
 * parent, credentials, cascading revocation, and charging every write to the acting
 * grant and every ancestor for every object under each one's scope (bytes + 512) and
 * 2048 bytes per descendant grant plus 128 per extra credential.
 *
 * It backs the in-memory grant service (`memory_store.js`) that tests and the local
 * development server use in place of vau.place.
 */

const { bytesToHex, randomBytes, sha256Hex, utf8 } = require("./bytes");

const OPERATIONS = ["create", "modify", "delete", "list", "delegate", "subscribe", "publish"];

class ModelRefusal extends Error {
    /** @param {string} code */
    constructor(code) {
        super(code);
        this.name = "ModelRefusal";
        this.code = code;
    }
}

/**
 * @param {unknown} object
 * @returns {object is ModelRefusal}
 */
function isModelRefusal(object) {
    return object instanceof ModelRefusal;
}

/**
 * @param {string} key
 * @returns {boolean}
 */
function keySyntax(key) {
    return key.length > 0 && key.split("/").every((part) =>
        part.length > 0 && [...part].every((c, i) => /[A-Za-z0-9_-]/.test(c) || (i > 0 && c === ".")));
}

/**
 * @param {string} key
 * @returns {boolean}
 */
function validKey(key) {
    return utf8(key).length <= 255 && keySyntax(key);
}

/**
 * @param {string} loc
 * @returns {boolean}
 */
function validScope(loc) {
    if (loc.length > 257) return false;
    if (loc === "*" || loc === "") return true;
    if (loc.endsWith("*")) {
        const prefix = loc.slice(0, -1);
        return keySyntax(prefix.endsWith("/") ? prefix.slice(0, -1) : prefix);
    }
    return keySyntax(loc);
}

/**
 * @param {string} loc
 * @param {string} key
 * @returns {boolean}
 */
function matches(loc, key) {
    if (loc === "") return false;
    if (loc.endsWith("*")) return key.startsWith(loc.slice(0, -1));
    return key === loc;
}

/**
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function subset(child, parent) {
    if (!validScope(child) || !validScope(parent)) return false;
    if (child === "" || parent === "*") return true;
    if (parent.endsWith("*")) return child.startsWith(parent.slice(0, -1));
    return child === parent;
}

/**
 * @param {string} key
 * @returns {Array<string>}
 */
function parentsOf(key) {
    /** @type {Array<string>} */
    const out = [];
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
        out.push(key.slice(0, i));
    }
    return out;
}

/**
 * @typedef {object} ModelGrant
 * @property {string} id
 * @property {string | undefined} parent
 * @property {string} locations
 * @property {Array<string>} operations
 * @property {number | undefined} maxBytes
 * @property {number | undefined} maxObjects
 * @property {string} issuerHash
 * @property {Array<{ id: string, hash: string }>} credentials
 */

/**
 * @typedef {object} ModelState
 * @property {Map<string, ModelGrant>} grants
 * @property {Map<string, Uint8Array>} objects
 * @property {Set<string>} directories
 * @property {Map<string, string>} published - key -> sha256
 */

/** @returns {ModelState} */
function emptyState() {
    return { grants: new Map(), objects: new Map(), directories: new Set(), published: new Map() };
}

/**
 * A deep copy, used to model a store restored from an older backup.
 * @param {ModelState} state
 * @returns {ModelState}
 */
function copyState(state) {
    return {
        grants: new Map([...state.grants].map(([id, g]) => [id, { ...g, operations: [...g.operations], credentials: [...g.credentials] }])),
        objects: new Map(state.objects),
        directories: new Set(state.directories),
        published: new Map(state.published),
    };
}

/** @returns {{ id: string, token: string }} */
function newCredential() {
    return { id: bytesToHex(randomBytes(16)), token: bytesToHex(randomBytes(32)) };
}

/**
 * @param {string} token
 * @returns {string}
 */
function tokenHash(token) {
    return sha256Hex(utf8(token));
}

/**
 * @param {ModelState} state
 * @param {string} token
 * @returns {ModelGrant}
 */
function userGrant(state, token) {
    const hash = tokenHash(token);
    for (const grant of state.grants.values()) {
        if (grant.credentials.some((c) => c.hash === hash)) return grant;
    }
    throw new ModelRefusal("invalid_grant_user_token");
}

/**
 * @param {ModelState} state
 * @param {string} id
 * @returns {Array<ModelGrant>}
 */
function ancestors(state, id) {
    /** @type {Array<ModelGrant>} */
    const out = [];
    /** @type {string | undefined} */
    let next = id;
    while (next !== undefined) {
        const grant = state.grants.get(next);
        if (grant === undefined) throw new ModelRefusal("internal");
        out.push(grant);
        next = grant.parent;
    }
    return out;
}

/**
 * @param {ModelState} state
 * @param {string} id
 * @returns {Array<ModelGrant>}
 */
function descendants(state, id) {
    return [...state.grants.values()].filter((g) => ancestors(state, g.id).some((a) => a.id === id));
}

/**
 * Usage of one grant, optionally as if `replacement` were written.
 * @param {ModelState} state
 * @param {ModelGrant} grant
 * @param {{ key: string, bytes: number } | undefined} replacement
 * @returns {{ bytes: number, objects: number }}
 */
function usage(state, grant, replacement) {
    let bytes = 0;
    let objects = 0;
    for (const [key, value] of state.objects) {
        if (!matches(grant.locations, key)) continue;
        bytes += (replacement !== undefined && replacement.key === key ? replacement.bytes : value.length) + 512;
        objects += 1;
    }
    if (replacement !== undefined && !state.objects.has(replacement.key) && matches(grant.locations, replacement.key)) {
        bytes += replacement.bytes + 512;
        objects += 1;
    }
    for (const child of descendants(state, grant.id)) {
        bytes += 2048 + Math.max(0, child.credentials.length - 1) * 128;
    }
    return { bytes, objects };
}

/**
 * @param {ModelState} state
 * @param {string} id
 * @param {{ key: string, bytes: number } | undefined} replacement
 * @param {number} extraBytes
 */
function checkCapacity(state, id, replacement, extraBytes) {
    for (const grant of ancestors(state, id)) {
        const used = usage(state, grant, replacement);
        if ((grant.maxBytes !== undefined && used.bytes + extraBytes > grant.maxBytes) ||
            (grant.maxObjects !== undefined && used.objects > grant.maxObjects)) {
            throw new ModelRefusal("grant_quota_exceeded");
        }
    }
}

module.exports = {
    OPERATIONS,
    ModelRefusal,
    ancestors,
    checkCapacity,
    copyState,
    descendants,
    emptyState,
    isModelRefusal,
    matches,
    newCredential,
    parentsOf,
    subset,
    tokenHash,
    usage,
    userGrant,
    validKey,
    validScope,
};
