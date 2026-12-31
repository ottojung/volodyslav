/**
 * Invitation links and objects (`docs/specs/skrynia-grants-and-devices.md`, decision D18).
 *
 * A link is `<app url>#k=<secret>&p=<program id>`. The 256-bit secret `k` travels only in
 * the fragment, which browsers never send to a server. The invitation object lives at
 * `vy-join/<sha256(k)>`, so a log line with its key reveals nothing of `k`, and its body
 * is encrypted with AES-GCM under a key derived from `k` with HKDF, so a leaked key
 * reveals nothing either. This is the only cryptography in the design.
 */

const { fromBase64Url, fromUtf8, ownBuffer, randomBytes, toBase64Url, utf8 } = require("./bytes");
const { invitationKey } = require("./layout");

/** @typedef {import('./client').GrantClient} GrantClient */

/**
 * The decrypted invitation.
 * @typedef {object} Invitation
 * @property {string} root
 * @property {string} device
 * @property {string} label
 * @property {import('./settings').DeviceTokens} tokens
 * @property {string | null} owner - The owner token, only in an owner link.
 * @property {string | null} ownerGrantId
 * @property {string | null} invite - The invitation token, only in an owner link.
 * @property {string | null} restoreFrom - The folder a re-issued device continues.
 * @property {string} expires - ISO time after which the link no longer opens.
 */

class InvitationError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "InvitationError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvitationError}
 */
function isInvitationError(object) {
    return object instanceof InvitationError;
}

/**
 * @param {Uint8Array} secret
 * @returns {Promise<CryptoKey>}
 */
async function keyOf(secret) {
    const subtle = globalThis.crypto.subtle;
    const material = await subtle.importKey("raw", ownBuffer(secret), "HKDF", false, ["deriveKey"]);
    return await subtle.deriveKey(
        { name: "HKDF", hash: "SHA-256", salt: ownBuffer(utf8("volodyslav-invitation")), info: ownBuffer(utf8("v1")) },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"]
    );
}

/**
 * @param {Uint8Array} secret
 * @param {Invitation} invitation
 * @returns {Promise<Uint8Array>}
 */
async function sealInvitation(secret, invitation) {
    const iv = randomBytes(12);
    const sealed = await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: ownBuffer(iv) }, await keyOf(secret), ownBuffer(utf8(JSON.stringify({ format: 1, ...invitation }))));
    return utf8(JSON.stringify({ format: 1, iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(sealed)) }));
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function fields(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new InvitationError("invitation is malformed");
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = v;
    return out;
}

/**
 * @param {Record<string, unknown>} r
 * @param {string} name
 * @returns {string | null}
 */
function nullableText(r, name) {
    const value = r[name];
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") throw new InvitationError("invitation field " + name + " is malformed");
    return value;
}

/**
 * @param {Uint8Array} secret
 * @param {Uint8Array} bytes
 * @returns {Promise<Invitation>}
 */
async function openInvitation(secret, bytes) {
    const envelope = fields(JSON.parse(fromUtf8(bytes)));
    const iv = typeof envelope["iv"] === "string" ? fromBase64Url(envelope["iv"]) : undefined;
    const ciphertext = typeof envelope["ciphertext"] === "string" ? fromBase64Url(envelope["ciphertext"]) : undefined;
    if (iv === undefined || ciphertext === undefined) throw new InvitationError("invitation envelope is malformed");
    /** @type {ArrayBuffer} */
    let plain;
    try {
        plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: ownBuffer(iv) }, await keyOf(secret), ownBuffer(ciphertext));
    } catch {
        throw new InvitationError("the invitation does not open with this link");
    }
    const r = fields(JSON.parse(fromUtf8(new Uint8Array(plain))));
    const tokens = fields(r["tokens"]);
    /** @param {string} name */
    const text = (name) => {
        const value = nullableText(r, name);
        if (value === null) throw new InvitationError("invitation lacks " + name);
        return value;
    };
    /** @param {string} name */
    const token = (name) => {
        const value = tokens[name];
        if (typeof value !== "string") throw new InvitationError("invitation lacks the " + name + " token");
        return value;
    };
    return {
        root: text("root"), device: text("device"), label: text("label"), expires: text("expires"),
        tokens: { own: token("own"), reg: token("reg"), media: token("media"), jobs: token("jobs"), read: token("read") },
        owner: nullableText(r, "owner"), ownerGrantId: nullableText(r, "ownerGrantId"),
        invite: nullableText(r, "invite"), restoreFrom: nullableText(r, "restoreFrom"),
    };
}

/**
 * @param {string} appUrl - e.g. `https://vau.place/a/volodyslav/`.
 * @param {Uint8Array} secret
 * @param {string} programId
 * @returns {string}
 */
function invitationLink(appUrl, secret, programId) {
    return appUrl + "#k=" + toBase64Url(secret) + "&p=" + programId;
}

/**
 * @param {string} link
 * @returns {{ endpoint: string, appUrl: string, secret: Uint8Array, programId: string }}
 */
function parseInvitationLink(link) {
    const hash = link.indexOf("#");
    if (hash < 0) throw new InvitationError("the link has no invitation in it");
    const appUrl = link.slice(0, hash);
    const params = new URLSearchParams(link.slice(hash + 1));
    const secret = fromBase64Url(params.get("k") ?? "");
    const programId = params.get("p") ?? "";
    if (secret === undefined || secret.length !== 32 || !/^[0-9a-f]{64}$/.test(programId)) {
        throw new InvitationError("the link's invitation is malformed");
    }
    const origin = new URL(appUrl).origin;
    return { endpoint: origin + "/_skrynia/", appUrl, secret, programId };
}

/**
 * Write a new invitation and return its link.
 * @param {GrantClient} client
 * @param {string} inviteToken
 * @param {string} appUrl
 * @param {string} programId
 * @param {Invitation} invitation
 * @returns {Promise<{ link: string, key: string }>}
 */
async function createInvitation(client, inviteToken, appUrl, programId, invitation) {
    const secret = randomBytes(32);
    const key = invitationKey(secret);
    await client.create(inviteToken, key, await sealInvitation(secret, invitation));
    return { link: invitationLink(appUrl, secret, programId), key };
}

/**
 * @param {GrantClient} client
 * @param {Uint8Array} secret
 * @returns {Promise<Invitation>}
 */
async function readInvitation(client, secret) {
    return await openInvitation(secret, (await client.get(invitationKey(secret))).value);
}

module.exports = {
    createInvitation,
    isInvitationError,
    openInvitation,
    parseInvitationLink,
    readInvitation,
    sealInvitation,
};
