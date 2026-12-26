/**
 * The object `R/admin/<device>`: the issuer tokens of one device's grants, kept so any
 * owner device can manage any device (`docs/specs/skrynia-grants-and-devices.md`,
 * "Where issuer tokens live").
 *
 * ```
 * { "format": 1,
 *   "issuers": { "own": {grantId, issuerToken, userId}, "reg": ..., "media": ..., "jobs": ..., "read": ... },
 *   "cache": { grantId, issuerToken, maxBytes, maxObjects },    browsers with a cache folder only
 *   "replaces": { grantId, issuerToken },                       while a cache grant is being replaced
 *   "removed": true,                                            once an owner device removes the device
 *   "emptied": true }                                           once its grants are revoked and its cache folder emptied
 * ```
 *
 * The object is created once with the five issued roles. Every later change is a
 * `modify` with `ifSha256` of the bytes it read, so two owner devices cannot overwrite
 * each other; a change that loses the race reads the object again and decides again.
 */

const { fromUtf8, sha256Hex, utf8 } = require("./bytes");
const { isGrantUnknownOutcomeError, isRefusal } = require("./errors");
const layout = require("./layout");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {keyof import('./settings').DeviceTokens} DeviceRole */
/** @typedef {{ grantId: string, issuerToken: string, userId: string }} IssuedRole */
/** @typedef {Record<DeviceRole, IssuedRole>} DeviceIssuers */
/** @typedef {{ grantId: string, issuerToken: string, maxBytes: number, maxObjects: number }} CacheEntry */
/** @typedef {{ grantId: string, issuerToken: string }} ReplacedCache */

/** @type {ReadonlyArray<DeviceRole>} */
const DEVICE_ROLES = ["own", "reg", "media", "jobs", "read"];

/**
 * What `R/admin/<device>` holds, with the hash of the bytes it was read from.
 * @typedef {object} DeviceAdmin
 * @property {DeviceIssuers} issuers
 * @property {CacheEntry | undefined} cache
 * @property {ReplacedCache | undefined} replaces
 * @property {boolean} removed
 * @property {boolean} emptied
 * @property {string} sha - SHA-256 of the object's bytes, for a `modify` with `ifSha256`.
 */

class DeviceAdminFormatError extends Error {
    /** @param {string} message */
    constructor(message) {
        super("malformed device admin object: " + message);
        this.name = "DeviceAdminFormatError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is DeviceAdminFormatError}
 */
function isDeviceAdminFormatError(object) {
    return object instanceof DeviceAdminFormatError;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {unknown}
 */
function field(value, name) {
    return value !== null && typeof value === "object" && name in value ? Reflect.get(value, name) : undefined;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function text(value, name) {
    const found = field(value, name);
    if (typeof found !== "string") throw new DeviceAdminFormatError("lacks " + name);
    return found;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {number}
 */
function count(value, name) {
    const found = field(value, name);
    if (typeof found !== "number" || !Number.isSafeInteger(found) || found < 1) {
        throw new DeviceAdminFormatError("lacks " + name);
    }
    return found;
}

/**
 * Parse the bytes of `R/admin/<device>`. An object without `cache`, `replaces`,
 * `removed` or `emptied` is valid: those parts are optional.
 * @param {Uint8Array} bytes
 * @returns {DeviceAdmin}
 */
function parseDeviceAdmin(bytes) {
    /** @type {unknown} */
    let value;
    try {
        value = JSON.parse(fromUtf8(bytes));
    } catch {
        throw new DeviceAdminFormatError("not JSON");
    }
    const issuers = field(value, "issuers");
    /** @param {DeviceRole} role @returns {IssuedRole} */
    const role = (role) => {
        const entry = field(issuers, role);
        return { grantId: text(entry, "grantId"), issuerToken: text(entry, "issuerToken"), userId: text(entry, "userId") };
    };
    const cache = field(value, "cache");
    const replaces = field(value, "replaces");
    return {
        issuers: { own: role("own"), reg: role("reg"), media: role("media"), jobs: role("jobs"), read: role("read") },
        cache: cache === undefined ? undefined : {
            grantId: text(cache, "grantId"), issuerToken: text(cache, "issuerToken"),
            maxBytes: count(cache, "maxBytes"), maxObjects: count(cache, "maxObjects"),
        },
        replaces: replaces === undefined ? undefined : { grantId: text(replaces, "grantId"), issuerToken: text(replaces, "issuerToken") },
        removed: field(value, "removed") === true,
        emptied: field(value, "emptied") === true,
        sha: sha256Hex(bytes),
    };
}

/**
 * The bytes of an admin object holding `admin` (its `sha` is not part of it).
 * @param {Omit<DeviceAdmin, 'sha'>} admin
 * @returns {Uint8Array}
 */
function serializeDeviceAdmin(admin) {
    return utf8(JSON.stringify({
        format: 1,
        issuers: admin.issuers,
        ...(admin.cache === undefined ? {} : { cache: admin.cache }),
        ...(admin.replaces === undefined ? {} : { replaces: admin.replaces }),
        ...(admin.removed ? { removed: true } : {}),
        ...(admin.emptied ? { emptied: true } : {}),
    }));
}

/**
 * @param {GrantClient} client
 * @param {Root} root
 * @param {DeviceName} device
 * @returns {Promise<DeviceAdmin>}
 */
async function readDeviceAdmin(client, root, device) {
    return parseDeviceAdmin((await client.get(layout.adminKey(root, device))).value);
}

/** How often a change retries after another owner device changed the object first. */
const CHANGE_ATTEMPTS = 5;

class DeviceAdminChangeError extends Error {
    /** @param {string} device */
    constructor(device) {
        super(`R/admin/${device} kept changing while it was being updated`);
        this.name = "DeviceAdminChangeError";
    }
}

/**
 * Change `R/admin/<device>` with `modify` and `ifSha256`. `change` receives what the
 * object holds now and answers what it should hold, or `undefined` when nothing is to
 * change. A lost acknowledgement is settled by reading the object again.
 * @param {GrantClient} client
 * @param {string} ownerToken
 * @param {Root} root
 * @param {DeviceName} device
 * @param {(admin: DeviceAdmin) => Omit<DeviceAdmin, 'sha'> | undefined} change
 * @returns {Promise<DeviceAdmin>} - What the object holds after the change.
 */
async function changeDeviceAdmin(client, ownerToken, root, device, change) {
    const key = layout.adminKey(root, device);
    for (let attempt = 0; attempt < CHANGE_ATTEMPTS; attempt += 1) {
        const current = await readDeviceAdmin(client, root, device);
        const next = change(current);
        if (next === undefined) return current;
        const bytes = serializeDeviceAdmin(next);
        try {
            await client.modify(ownerToken, key, bytes, current.sha);
            return parseDeviceAdmin(bytes);
        } catch (error) {
            if (isRefusal(error, "content_mismatch")) continue;
            if (!isGrantUnknownOutcomeError(error)) throw error;
            const settled = await readDeviceAdmin(client, root, device);
            if (settled.sha === sha256Hex(bytes)) return settled;
        }
    }
    throw new DeviceAdminChangeError(device.name);
}

module.exports = {
    DEVICE_ROLES,
    changeDeviceAdmin,
    isDeviceAdminFormatError,
    parseDeviceAdmin,
    readDeviceAdmin,
    serializeDeviceAdmin,
};
