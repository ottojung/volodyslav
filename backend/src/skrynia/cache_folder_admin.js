/**
 * What an owner device does with other devices' cache folders
 * (`docs/specs/skrynia-grants-and-devices.md`, "Browsers that joined before the cache
 * folder", "Restoring a device whose installation lost its data", "Removing a device").
 *
 * A removed device is marked `removed` in `R/admin/<device>` before anything else, so
 * an interrupted removal is never forgotten: any owner device finishes it later
 * (`finishRemovedDevices`), revoking its grants and emptying its cache folder, and then
 * marks it `emptied`. A cache folder holds only data that is also in the published
 * Journal, so emptying it loses nothing.
 */

const { listAll } = require("./client");
const { isRefusal } = require("./errors");
const layout = require("./layout");
const { DEVICE_ROLES, changeDeviceAdmin, readDeviceAdmin } = require("./device_admin_object");
const {
    checkCacheRoom, delegateCacheGrant, isCacheRoomError, readAllDeviceAdmins, revokeGrantOnce,
} = require("./cache_grant");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').DeviceName} DeviceName */
/** @typedef {import('./device_admin_object').DeviceAdmin} DeviceAdmin */
/** @typedef {import('./device_admin_object').CacheEntry} CacheEntry */
/** @typedef {import('./cache_grant').OwnerAccess} OwnerAccess */
/** @typedef {import('./cache_grant').CacheCap} CacheCap */
/** @typedef {import('./cache_grant').CacheRoomError} CacheRoomError */

/**
 * The cache grants an owner device delegated and has not yet named in an admin object,
 * kept in its local store so a grant left over by an interruption is revoked.
 * @typedef {object} PendingCacheGrants
 * @property {() => Promise<Array<{ device: string, grantId: string, issuerToken: string }>>} list
 * @property {(grant: { device: string, grantId: string, issuerToken: string }) => Promise<void>} remember
 * @property {(grantId: string) => Promise<void>} forget
 */

class CacheFolderAdminError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "CacheFolderAdminError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is CacheFolderAdminError}
 */
function isCacheFolderAdminError(object) {
    return object instanceof CacheFolderAdminError;
}

/** A user id no credential has, for `deviceGrantsRevoked`. */
const PROBE_USER_ID = "0".repeat(32);

/**
 * Whether a device's grants are revoked, as a removal revokes them (`revokeGrant`), with
 * or without the `removed` mark. Asked of its `own` grant with a `revokeToken` for a user
 * no credential has: that changes nothing while the grant lives (`user_not_found`), and is
 * refused with `grant_not_found` once the grant is gone.
 * @param {GrantClient} client
 * @param {DeviceAdmin} admin
 * @returns {Promise<boolean>}
 */
async function deviceGrantsRevoked(client, admin) {
    const own = admin.issuers.own;
    try {
        await client.operation("revokeToken", { token: own.issuerToken, id: own.grantId, userId: PROBE_USER_ID });
    } catch (error) {
        if (isRefusal(error, "grant_not_found")) return true;
        if (isRefusal(error, "user_not_found")) return false;
        throw error;
    }
    return false;
}

/**
 * Delete every object of a device's cache folder with the owner token: each key is
 * deleted with the hash `head` reports, so a damaged object, whose bytes do not hash to
 * its name, is deleted too. A key already gone counts as deleted. The owner token may
 * delete anything under the root, so only a key that names an object of this device's
 * cache folder (`layout.cacheObjectOfKey`) is deleted, whatever `list` answers; any
 * other key is no cache object of this device, so it is left alone and not counted.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @returns {Promise<{ deleted: number, left: number }>}
 */
async function emptyCacheFolder(client, owner, device) {
    let deleted = 0;
    let left = 0;
    for (const key of await listAll(client, owner.ownerToken, layout.cacheScope(owner.root, device))) {
        if (layout.cacheObjectOfKey(owner.root, device, key) === undefined) continue;
        try {
            const meta = await client.head(key);
            await client.delete(owner.ownerToken, key, meta.sha256);
            deleted += 1;
        } catch (error) {
            if (isRefusal(error, "object_not_found")) {
                deleted += 1;
            } else if (isRefusal(error, "content_mismatch")) {
                left += 1;
            } else {
                throw error;
            }
        }
    }
    return { deleted, left };
}

/**
 * Mark a device `removed`, first of every removal or restore step.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @returns {Promise<DeviceAdmin>}
 */
async function markDeviceRemoved(client, owner, device) {
    return await changeDeviceAdmin(client, owner.ownerToken, owner.root, device,
        (admin) => (admin.removed ? undefined : { ...admin, removed: true }));
}

/**
 * Revoke every grant of a removed device, `G_cache` and a grant being replaced included.
 * @param {GrantClient} client
 * @param {DeviceAdmin} admin
 * @returns {Promise<void>}
 */
async function revokeAllGrants(client, admin) {
    for (const role of DEVICE_ROLES) await revokeGrantOnce(client, admin.issuers[role]);
    if (admin.cache !== undefined) await revokeGrantOnce(client, admin.cache);
    if (admin.replaces !== undefined) await revokeGrantOnce(client, admin.replaces);
}

/**
 * Empty a removed device's cache folder and, once nothing is left, mark it `emptied`.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @returns {Promise<boolean>} - Whether the folder is now empty and marked so.
 */
async function emptyRemovedCacheFolder(client, owner, device) {
    const { left } = await emptyCacheFolder(client, owner, device);
    if (left > 0) return false;
    await changeDeviceAdmin(client, owner.ownerToken, owner.root, device,
        (admin) => (admin.emptied || !admin.removed ? undefined : { ...admin, emptied: true }));
    return true;
}

/**
 * Remove a device: mark it removed, revoke every one of its grants, then empty its
 * cache folder. Its device folder stays, so its records remain available.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @returns {Promise<{ emptied: boolean }>}
 */
async function removeDeviceAndCache(client, owner, device) {
    const admin = await markDeviceRemoved(client, owner, device);
    await revokeAllGrants(client, admin);
    return { emptied: await emptyRemovedCacheFolder(client, owner, device) };
}

/**
 * Finish every removal an owner device left unfinished: a device marked `removed` and
 * not `emptied` has its grants revoked and its cache folder emptied.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @returns {Promise<Array<string>>} - Devices whose cache folder is still not empty.
 */
async function finishRemovedDevices(client, owner) {
    /** @type {Array<string>} */
    const unfinished = [];
    for (const [name, admin] of await readAllDeviceAdmins(client, owner)) {
        if (!admin.removed || admin.emptied) continue;
        await revokeAllGrants(client, admin);
        if (!await emptyRemovedCacheFolder(client, owner, layout.parseDeviceName(name))) unfinished.push(name);
    }
    return unfinished;
}

/**
 * Revoke the cache grants a previous run delegated and never named in an admin object.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {PendingCacheGrants} pending
 * @returns {Promise<void>}
 */
async function revokeLeftoverCacheGrants(client, owner, pending) {
    for (const grant of await pending.list()) {
        /** @type {DeviceAdmin | undefined} */
        let admin;
        try {
            admin = await readDeviceAdmin(client, owner.root, layout.parseDeviceName(grant.device));
        } catch (error) {
            if (!isRefusal(error, "object_not_found")) throw error;
        }
        if (admin?.cache?.grantId !== grant.grantId) await revokeGrantOnce(client, grant);
        await pending.forget(grant.grantId);
    }
}

/**
 * "Add cache folder" for a device that joined without one: the room check, then a
 * `G_cache` with no user token, named in the `cache` entry of `R/admin/<device>`. When
 * another owner device added one first, the new grant is revoked and that one is kept.
 * @param {GrantClient} client
 * @param {OwnerAccess} owner
 * @param {DeviceName} device
 * @param {CacheCap} cap
 * @param {PendingCacheGrants} pending
 * @returns {Promise<CacheEntry | CacheRoomError>}
 */
async function addCacheFolder(client, owner, device, cap, pending) {
    await revokeLeftoverCacheGrants(client, owner, pending);
    const admin = await readDeviceAdmin(client, owner.root, device);
    if (admin.removed) throw new CacheFolderAdminError(`device ${device.name} is removed`);
    if (admin.cache !== undefined) return admin.cache;
    if (await deviceGrantsRevoked(client, admin)) {
        throw new CacheFolderAdminError(`device ${device.name} is removed: its grants are revoked`);
    }
    const refused = await checkCacheRoom(client, owner, device, cap);
    if (isCacheRoomError(refused)) return refused;
    const entry = await delegateCacheGrant(client, owner, device, cap);
    await pending.remember({ device: device.name, grantId: entry.grantId, issuerToken: entry.issuerToken });
    const after = await changeDeviceAdmin(client, owner.ownerToken, owner.root, device,
        (current) => (current.cache !== undefined || current.removed ? undefined : { ...current, cache: entry }));
    if (after.cache?.grantId !== entry.grantId) await revokeGrantOnce(client, entry);
    await pending.forget(entry.grantId);
    if (after.cache === undefined) throw new CacheFolderAdminError(`device ${device.name} was removed meanwhile`);
    return after.cache;
}

module.exports = {
    addCacheFolder,
    deviceGrantsRevoked,
    emptyCacheFolder,
    emptyRemovedCacheFolder,
    finishRemovedDevices,
    isCacheFolderAdminError,
    markDeviceRemoved,
    removeDeviceAndCache,
    revokeAllGrants,
};
