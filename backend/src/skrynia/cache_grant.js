/**
 * The cache folder grant `G_cache` of a browser device
 * (`docs/specs/skrynia-grants-and-devices.md`, "Limits", "Browsers that joined before
 * the cache folder", "Removing a device"; `docs/specs/skrynia-local-storage-limit.md`,
 * "The cache folder").
 *
 * `G_cache` has scope `R/c/<device>/*` and the operations create, delete and list, and
 * limits of its own, the cache cap. An owner device delegates it with no user token and
 * keeps its issuer token in the `cache` entry of `R/admin/<device>`; the browser issues
 * its own token from there, once per grant id. Every cache object is also charged to
 * `G_app`, so an owner device gives a cap only when `G_app` has room for every cap at
 * once (the room check).
 */

const { listAll } = require("./client");
const { isRefusal } = require("./errors");
const layout = require("./layout");
const { isDeviceAdminFormatError, readDeviceAdmin } = require("./device_admin_object");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {import('./device_admin_object').CacheEntry} CacheEntry */
/** @typedef {import('./device_admin_object').DeviceAdmin} DeviceAdmin */
/** @typedef {import('./settings').CacheToken} CacheToken */
/** @typedef {{ maxBytes: number, maxObjects: number }} CacheCap */

/** The cache cap a browser gets unless an owner device gives another. */
const DEFAULT_CACHE_CAP = Object.freeze({ maxBytes: 1024 * 1024 * 1024, maxObjects: 100000 });

/** What a grant costs its parent, and what the grant service charges per object. */
const GRANT_BYTES = 2048;
const OBJECT_OVERHEAD_BYTES = 512;

/** The owner token and its grant, which only an owner device holds. */
/** @typedef {{ ownerToken: string, ownerGrantId: string, root: Root }} OwnerAccess */

/**
 * The room check refused a cap: `G_app` cannot hold every cache cap at once.
 */
class CacheRoomError extends Error {
    /**
     * @param {{ bytes: number, objects: number }} needed
     * @param {{ bytes: number, objects: number }} limit
     */
    constructor(needed, limit) {
        super(`G_app has no room for this cache folder: it would need ${needed.bytes} bytes and ` +
            `${needed.objects} objects, and holds at most ${limit.bytes} bytes and ${limit.objects} objects`);
        this.name = "CacheRoomError";
        this.needed = needed;
        this.limit = limit;
    }
}

/**
 * @param {unknown} object
 * @returns {object is CacheRoomError}
 */
function isCacheRoomError(object) {
    return object instanceof CacheRoomError;
}

class CacheGrantReplyError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "CacheGrantReplyError";
    }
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
 * @returns {number}
 */
function numberOf(value, name) {
    const found = field(value, name);
    if (typeof found !== "number") throw new CacheGrantReplyError("grant reply lacks " + name);
    return found;
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function textOf(value, name) {
    const found = field(value, name);
    if (typeof found !== "string") throw new CacheGrantReplyError("grant reply lacks " + name);
    return found;
}

/**
 * Every device's admin object, by device name. Objects that cannot be read are left
 * out, so one damaged object does not stop device management.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<Map<string, DeviceAdmin>>}
 */
async function readAllDeviceAdmins(client, owner) {
    /** @type {Map<string, DeviceAdmin>} */
    const admins = new Map();
    const prefix = owner.root.text + "/admin/";
    for (const key of await listAll(client, owner.ownerToken, layout.adminScope(owner.root))) {
        const name = key.slice(prefix.length);
        if (!/^[a-z]{16}$/.test(name)) continue;
        try {
            admins.set(name, await readDeviceAdmin(client, owner.root, layout.parseDeviceName(name)));
        } catch (error) {
            if (isRefusal(error, "object_not_found") || isDeviceAdminFormatError(error)) continue;
            throw error;
        }
    }
    return admins;
}

/**
 * The bytes and objects of the largest device folder, as the grant service charges
 * them: the margin for one extra full copy of it after a migration.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<{ bytes: number, objects: number }>}
 */
async function largestDeviceFolder(client, owner) {
    /** @type {Map<string, { bytes: number, objects: number }>} */
    const folders = new Map();
    const prefix = owner.root.text + "/d/";
    for (const key of await listAll(client, owner.ownerToken, layout.deviceFoldersScope(owner.root))) {
        const device = key.slice(prefix.length).split("/")[0] ?? "";
        let bytes;
        try {
            bytes = (await client.head(key)).bytes;
        } catch (error) {
            if (isRefusal(error, "object_not_found")) continue;
            throw error;
        }
        const folder = folders.get(device) ?? { bytes: 0, objects: 0 };
        folders.set(device, { bytes: folder.bytes + bytes + OBJECT_OVERHEAD_BYTES, objects: folder.objects + 1 });
    }
    let largest = { bytes: 0, objects: 0 };
    for (const folder of folders.values()) {
        largest = { bytes: Math.max(largest.bytes, folder.bytes), objects: Math.max(largest.objects, folder.objects) };
    }
    return largest;
}

/**
 * The room check: whether `G_app` holds room for every live cache cap at once, with
 * `cap` given to `device` in place of the cap it has now. `newGrant` says whether a new
 * grant is delegated for it, which costs `G_app` the grant itself.
 *
 * It counts what is already in live cache folders twice (in `G_app`'s use and in their
 * caps), which errs toward refusing.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @param {CacheCap} cap
 * @returns {Promise<CacheRoomError | undefined>}
 */
async function checkCacheRoom(client, owner, device, cap) {
    const view = await client.operation("inspect", { token: owner.ownerToken, id: owner.ownerGrantId });
    const usage = field(view, "usage");
    const limit = { bytes: numberOf(view, "maxBytes"), objects: numberOf(view, "maxObjects") };
    const needed = { bytes: numberOf(usage, "bytes") + GRANT_BYTES, objects: numberOf(usage, "objects") };
    for (const [name, admin] of await readAllDeviceAdmins(client, owner)) {
        if (name === device.name || admin.removed || admin.cache === undefined) continue;
        needed.bytes += admin.cache.maxBytes;
        needed.objects += admin.cache.maxObjects;
    }
    needed.bytes += cap.maxBytes;
    needed.objects += cap.maxObjects;
    const margin = await largestDeviceFolder(client, owner);
    needed.bytes += margin.bytes;
    needed.objects += margin.objects;
    if (needed.bytes > limit.bytes || needed.objects > limit.objects) {
        return new CacheRoomError(needed, limit);
    }
    return undefined;
}

/**
 * Delegate a `G_cache` for `device` with `cap`, issuing no user token: the browser
 * issues its own from the entry this returns.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @param {CacheCap} cap
 * @returns {Promise<CacheEntry>}
 */
async function delegateCacheGrant(client, owner, device, cap) {
    const grant = await client.operation("delegate", {
        token: owner.ownerToken, locations: layout.cacheScope(owner.root, device),
        operations: ["create", "delete", "list"], maxBytes: cap.maxBytes, maxObjects: cap.maxObjects,
    });
    return {
        grantId: textOf(grant, "id"), issuerToken: textOf(grant, "issuerToken"),
        maxBytes: cap.maxBytes, maxObjects: cap.maxObjects,
    };
}

/**
 * Revoke a grant by its issuer token; a grant already gone counts as revoked.
 * @param {GrantClient} client
 * @param {{ grantId: string, issuerToken: string }} grant
 * @returns {Promise<void>}
 */
async function revokeGrantOnce(client, grant) {
    try {
        await client.operation("revokeGrant", { token: grant.issuerToken, id: grant.grantId });
    } catch (error) {
        if (!isRefusal(error, "grant_not_found")) throw error;
    }
}

module.exports = {
    CacheRoomError,
    DEFAULT_CACHE_CAP,
    checkCacheRoom,
    delegateCacheGrant,
    isCacheRoomError,
    readAllDeviceAdmins,
    revokeGrantOnce,
};
