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
const { largestDeviceFolder } = require("./device_folder_size");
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

/** What a grant costs its parent. */
const GRANT_BYTES = 2048;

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
 * Every device's admin object, by device name, and how many listed admin objects do
 * not parse. Objects that cannot be read are left out of the map, so one damaged object
 * does not stop device management.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<{ admins: Map<string, DeviceAdmin>, unreadable: number }>}
 */
async function readDeviceAdmins(client, owner) {
    /** @type {Map<string, DeviceAdmin>} */
    const admins = new Map();
    let unreadable = 0;
    const prefix = owner.root.text + "/admin/";
    for (const key of await listAll(client, owner.ownerToken, layout.adminScope(owner.root))) {
        const name = key.slice(prefix.length);
        if (!/^[a-z]{16}$/.test(name)) continue;
        try {
            admins.set(name, await readDeviceAdmin(client, owner.root, layout.parseDeviceName(name)));
        } catch (error) {
            if (isDeviceAdminFormatError(error)) {
                unreadable += 1;
                continue;
            }
            if (isRefusal(error, "object_not_found")) continue;
            throw error;
        }
    }
    return { admins, unreadable };
}

/**
 * Every device's admin object that can be read, by device name.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<Map<string, DeviceAdmin>>}
 */
async function readAllDeviceAdmins(client, owner) {
    return (await readDeviceAdmins(client, owner)).admins;
}

/**
 * The room check's sum: what `G_app` needs for every live cache cap at once, and what
 * it holds. With `change`, `change.cap` is given to `change.device` in place of the cap
 * it has now, and the new cache grant costs `G_app` the grant itself, and
 * `change.alsoDelegated` grants made with it (a new device's five) cost as much each.
 * `cached` names the other devices with a live cache folder, largest cap first.
 *
 * It counts what is already in live cache folders twice (in `G_app`'s use and in their
 * caps), and an admin object it cannot read as one more browser with the default cap,
 * which errs toward refusing.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {{ device: DeviceName, cap: CacheCap, alsoDelegated: number } | undefined} change
 * @returns {Promise<{ needed: { bytes: number, objects: number }, limit: { bytes: number, objects: number }, cached: Array<string> }>}
 */
async function cacheRoomSum(client, owner, change) {
    const view = await client.operation("inspect", { token: owner.ownerToken, id: owner.ownerGrantId });
    const usage = field(view, "usage");
    const limit = { bytes: numberOf(view, "maxBytes"), objects: numberOf(view, "maxObjects") };
    const needed = { bytes: numberOf(usage, "bytes"), objects: numberOf(usage, "objects") };
    const { admins, unreadable } = await readDeviceAdmins(client, owner);
    /** @type {Array<{ name: string, bytes: number }>} */
    const caps = [];
    for (const [name, admin] of admins) {
        if (name === change?.device.name || admin.removed || admin.cache === undefined) continue;
        needed.bytes += admin.cache.maxBytes;
        needed.objects += admin.cache.maxObjects;
        caps.push({ name, bytes: admin.cache.maxBytes });
    }
    needed.bytes += unreadable * DEFAULT_CACHE_CAP.maxBytes;
    needed.objects += unreadable * DEFAULT_CACHE_CAP.maxObjects;
    if (change !== undefined) {
        needed.bytes += GRANT_BYTES * (1 + change.alsoDelegated) + change.cap.maxBytes;
        needed.objects += change.cap.maxObjects;
    }
    const margin = await largestDeviceFolder(client, owner.ownerToken, owner.root);
    needed.bytes += margin.bytes;
    needed.objects += margin.objects;
    const cached = caps.sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1)).map((c) => c.name);
    return { needed, limit, cached };
}

/**
 * @param {{ bytes: number, objects: number }} needed
 * @param {{ bytes: number, objects: number }} limit
 * @returns {boolean}
 */
function fits(needed, limit) {
    return needed.bytes <= limit.bytes && needed.objects <= limit.objects;
}

/**
 * The room check: whether `G_app` holds room for every live cache cap at once, with
 * `cap` given to `device` in place of the cap it has now (`cacheRoomSum`).
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @param {CacheCap} cap
 * @param {number} [alsoDelegated]
 * @returns {Promise<CacheRoomError | undefined>}
 */
async function checkCacheRoom(client, owner, device, cap, alsoDelegated = 0) {
    const { needed, limit } = await cacheRoomSum(client, owner, { device, cap, alsoDelegated });
    return fits(needed, limit) ? undefined : new CacheRoomError(needed, limit);
}

/**
 * The room check of the caps as they are, which the Devices page runs each time it
 * opens: two owner devices acting at the same moment could still overcommit `G_app`.
 * `undefined` when every cap fits; else the sum, with the devices whose caps to lower.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<{ needed: { bytes: number, objects: number }, limit: { bytes: number, objects: number }, cached: Array<string> } | undefined>}
 */
async function cacheRoomShortfall(client, owner) {
    const sum = await cacheRoomSum(client, owner, undefined);
    return fits(sum.needed, sum.limit) ? undefined : sum;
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
    cacheRoomShortfall,
    checkCacheRoom,
    delegateCacheGrant,
    isCacheRoomError,
    readAllDeviceAdmins,
    revokeGrantOnce,
};
