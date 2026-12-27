/**
 * The devices of this installation's folder: list, add, restore and remove, and give a
 * browser that joined without one its cache folder
 * (`docs/specs/skrynia-grants-and-devices.md`). Used by the command line and by the
 * devices route, so a browser owner device can add devices too.
 */

const skrynia = require('../../../skrynia');
const { fromDays } = require('../../../datetime');
const { openJoinedTransport } = require('./transport');
const { rememberInvitation } = require('./invitations');

/** @typedef {import('./transport').TransportCapabilities & { datetime: import('../../../datetime').Datetime, logger: import('../../../logger').Logger }} DeviceAdminCapabilities */

/** How long an invitation link can be opened. */
const INVITATION_DAYS = 7;

/** A device request this installation cannot make, such as adding a device on a non-owner device. */
class DeviceAdminError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'DeviceAdminError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is DeviceAdminError}
 */
function isDeviceAdminError(object) {
    return object instanceof DeviceAdminError;
}

/**
 * @param {skrynia.TransportSettings} settings
 * @param {string} what
 * @returns {skrynia.OwnerAccess}
 */
function requireOwner(settings, what) {
    if (settings.ownerToken === undefined || settings.ownerGrantId === undefined || settings.inviteToken === undefined) {
        throw new DeviceAdminError('only an owner device can ' + what);
    }
    return { ownerToken: settings.ownerToken, ownerGrantId: settings.ownerGrantId, root: settings.root };
}

/** Where an owner device keeps the cache grants it delegated and has not yet named. */
const PENDING_CACHE_PREFIX = 'pending-cache-grant/';

/**
 * @param {skrynia.LocalStore} store
 * @returns {skrynia.PendingCacheGrants}
 */
function pendingCacheGrants(store) {
    return {
        async list() {
            /** @type {Array<{ device: string, grantId: string, issuerToken: string }>} */
            const out = [];
            for (const [, value] of await store.listValues(PENDING_CACHE_PREFIX)) {
                const device = value !== null && typeof value === 'object' ? Reflect.get(value, 'device') : undefined;
                const grantId = value !== null && typeof value === 'object' ? Reflect.get(value, 'grantId') : undefined;
                const issuerToken = value !== null && typeof value === 'object' ? Reflect.get(value, 'issuerToken') : undefined;
                if (typeof device === 'string' && typeof grantId === 'string' && typeof issuerToken === 'string') {
                    out.push({ device, grantId, issuerToken });
                }
            }
            return out;
        },
        async remember(grant) { await store.writeValue(PENDING_CACHE_PREFIX + grant.grantId, grant); },
        async forget(grantId) { await store.deleteValue(PENDING_CACHE_PREFIX + grantId); },
    };
}

/**
 * @template T
 * @param {DeviceAdminCapabilities} capabilities
 * @param {(context: { client: skrynia.GrantClient, settings: skrynia.TransportSettings, store: skrynia.LocalStore }) => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withTransport(capabilities, procedure) {
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        return await procedure({ client, settings, store });
    } finally {
        await store.close();
    }
}

/**
 * @typedef {object} DeviceListing
 * @property {string} device
 * @property {string} label
 * @property {boolean} self - Whether it is this installation.
 * @property {'none' | 'active' | 'removed' | 'removed, cache not yet emptied' | 'removed, grants revoked' | 'unknown'} cache -
 *   What an owner device knows of its cache folder from `R/admin/<device>`, and, for a
 *   device not marked removed, whether its grants are revoked; `unknown` elsewhere.
 */

/**
 * Every registration `R/dev/<device>`: its device, label, Journal writer and when it
 * joined (an ISO time, as `claimRegistration` writes it).
 * @typedef {{ device: string, label: string, writer: string | undefined, joined: string | undefined }} Registration
 */

/**
 * @param {skrynia.GrantClient} client
 * @param {skrynia.TransportSettings} settings
 * @returns {Promise<Array<Registration>>}
 */
async function readRegistrations(client, settings) {
    const keys = await skrynia.listAll(client, settings.tokens.read, skrynia.registrationsScope(settings.root));
    /** @type {Array<Registration>} */
    const out = [];
    for (const key of keys) {
        /** @type {unknown} */
        const registration = JSON.parse(skrynia.fromUtf8((await client.get(key)).value));
        const fields = registration !== null && typeof registration === 'object' ? registration : {};
        const device = 'device' in fields ? String(fields.device) : key.slice(key.lastIndexOf('/') + 1);
        const label = 'label' in fields ? String(fields.label) : '';
        const writer = 'writer' in fields && typeof fields.writer === 'string' ? fields.writer : undefined;
        const joined = 'joined' in fields && typeof fields.joined === 'string' ? fields.joined : undefined;
        out.push({ device, label, writer, joined });
    }
    return out;
}

/**
 * The device that joined after `old` and registered `old`'s writer: a restore link made
 * earlier for `old` was opened, and that device continues it. Restoring `old` again
 * would make two copies of one writer, so `addDevice` refuses it; a restore that stopped
 * before its link was opened (the page lists removed devices for that) can be made
 * again. A device that `old` itself continues joined before it, so it does not count.
 * @param {Array<Registration>} registrations
 * @param {string} old
 * @returns {string | undefined} - The continuing device's label, or its name.
 */
function continuedBy(registrations, old) {
    const own = registrations.find((r) => r.device === old);
    if (own?.writer === undefined || own.joined === undefined) return undefined;
    const since = own.joined;
    const other = registrations.find((r) => r.device !== old && r.writer === own.writer &&
        r.joined !== undefined && r.joined > since);
    return other === undefined ? undefined : other.label || other.device;
}

/**
 * When the cache caps no longer fit in `G_app` at once (two owner devices gave caps at
 * the same moment): what they need and what it holds, and the browsers with a cache
 * folder, largest cap first, by label (`docs/specs/skrynia-grants-and-devices.md`,
 * "Limits").
 * @typedef {{ neededBytes: number, limitBytes: number, neededObjects: number, limitObjects: number, browsers: Array<string> }} CacheRoomWarning
 */

/**
 * @param {DeviceAdminCapabilities} capabilities
 * @returns {Promise<{ owner: boolean, devices: Array<DeviceListing>, cacheRoom: CacheRoomWarning | null }>}
 */
async function listDevices(capabilities) {
    return await withTransport(capabilities, async ({ client, settings }) => {
        const view = await ownerViewOfCaches(capabilities, client, settings);
        const admins = view?.admins;
        /** @type {Array<DeviceListing>} */
        const devices = [];
        const registrations = await readRegistrations(client, settings);
        for (const { device, label } of registrations) {
            const continued = continuedBy(registrations, device) !== undefined;
            const cache = await cacheStatusOf(capabilities, client, admins, device, continued);
            devices.push({ device, label, self: device === settings.device.name, cache });
        }
        const shortfall = view?.shortfall;
        const labelOf = (/** @type {string} */ name) => registrations.find((r) => r.device === name)?.label || name;
        const cacheRoom = shortfall === undefined ? null : {
            neededBytes: shortfall.needed.bytes, limitBytes: shortfall.limit.bytes,
            neededObjects: shortfall.needed.objects, limitObjects: shortfall.limit.objects,
            browsers: shortfall.cached.map(labelOf),
        };
        return { owner: settings.inviteToken !== undefined, devices, cacheRoom };
    });
}

/**
 * On an owner device: finish removals left unfinished, then read every admin object, so
 * the listing can say which devices have a cache folder, and run the room check of the
 * caps as they are (`cacheRoomShortfall`). Elsewhere `undefined`. The room check lists
 * every device folder, a few requests per device, which the page pays only when it opens.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {skrynia.GrantClient} client
 * @param {skrynia.TransportSettings} settings
 * @returns {Promise<{ admins: Map<string, skrynia.DeviceAdmin>, shortfall: Awaited<ReturnType<typeof skrynia.cacheRoomShortfall>> } | undefined>}
 */
async function ownerViewOfCaches(capabilities, client, settings) {
    if (settings.ownerToken === undefined || settings.ownerGrantId === undefined) return undefined;
    const owner = { ownerToken: settings.ownerToken, ownerGrantId: settings.ownerGrantId, root: settings.root };
    /** @type {Map<string, skrynia.DeviceAdmin>} */
    let admins;
    try {
        await skrynia.finishRemovedDevices(client, owner);
        admins = await skrynia.readAllDeviceAdmins(client, owner);
    } catch (error) {
        capabilities.logger.logWarning({ error }, 'Could not read or finish device removals; trying again next time');
        return undefined;
    }
    try {
        return { admins, shortfall: await skrynia.cacheRoomShortfall(client, owner) };
    } catch (error) {
        capabilities.logger.logWarning({ error }, 'Could not check that every cache folder fits on vau.place; trying again next time');
        return { admins, shortfall: undefined };
    }
}

/**
 * A device whose grants are revoked with no `removed` mark is shown as removed too: it
 * can no longer reach vau.place, so it takes no cache folder. A probe that fails (busy,
 * unanswered) makes that device `unknown` rather than fail the whole listing. So is a
 * device another device continues (`continuedBy`) with no `removed` mark: an older
 * build's restore revoked its tokens and left its grants, so it reads as live to the
 * probe; it takes no cache folder, and "Finish removal" revokes its grants.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {skrynia.GrantClient} client
 * @param {Map<string, skrynia.DeviceAdmin> | undefined} admins
 * @param {string} device
 * @param {boolean} continued - Whether a device that joined later continues its writer.
 * @returns {Promise<DeviceListing['cache']>}
 */
async function cacheStatusOf(capabilities, client, admins, device, continued) {
    const admin = admins?.get(device);
    if (admin === undefined) return 'unknown';
    if (admin.removed) return admin.emptied ? 'removed' : 'removed, cache not yet emptied';
    if (continued) return 'removed, grants revoked';
    try {
        if (await skrynia.deviceGrantsRevoked(client, admin)) return 'removed, grants revoked';
    } catch (error) {
        capabilities.logger.logWarning({ error, device }, 'Could not tell whether a device is removed; showing it as unknown');
        return 'unknown';
    }
    return admin.cache === undefined ? 'none' : 'active';
}

/**
 * On an owner device: an invitation link for a new device, or, with `restoreFrom`, for
 * one that continues a lost device's writer.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {{ appUrl: string, label: string, browser: boolean, owner?: boolean, restoreFrom?: string }} request
 * @returns {Promise<{ link: string, device: string, expires: string, cacheRefused: string | null }>}
 */
async function addDevice(capabilities, request) {
    return await withTransport(capabilities, async ({ client, settings, store }) => {
        requireOwner(settings, 'add devices');
        if (request.label.trim() === '') throw new DeviceAdminError('a new device needs a name');
        if (request.restoreFrom === settings.device.name) throw new DeviceAdminError('this device cannot restore itself');
        if (request.restoreFrom !== undefined) {
            const by = continuedBy(await readRegistrations(client, settings), request.restoreFrom);
            if (by !== undefined) throw new DeviceAdminError(`${request.restoreFrom} is already restored: ${by} continues it`);
        }
        const expires = capabilities.datetime.now().advance(fromDays(INVITATION_DAYS)).toISOString();
        const { link, device, invitationKey, cacheRefused } = await skrynia.inviteDevice(client, settings, {
            appUrl: request.appUrl, label: request.label, expires, owner: request.owner === true, browser: request.browser,
            restoreFrom: request.restoreFrom === undefined ? undefined : skrynia.parseDeviceName(request.restoreFrom),
        });
        // Deleted by this device's synchronization once the new device registers.
        await rememberInvitation(store, { key: invitationKey, device: device.name, expires });
        return { link, device: device.name, expires, cacheRefused: cacheRefused === undefined ? null : cacheRefused.message };
    });
}

/**
 * On an owner device: stop a device writing and empty its cache folder. Its records stay
 * readable.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {string} name
 * @returns {Promise<void>}
 */
async function removeDevice(capabilities, name) {
    await withTransport(capabilities, async ({ client, settings }) => {
        const owner = requireOwner(settings, 'remove devices');
        if (name === settings.device.name) throw new DeviceAdminError('this device cannot remove itself');
        await skrynia.removeDeviceAndCache(client, owner, skrynia.parseDeviceName(name));
    });
}

/**
 * On an owner device: give a browser that joined without one its cache folder. The
 * browser takes it up at its next synchronization.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {string} name
 * @returns {Promise<void>}
 */
async function addCacheFolder(capabilities, name) {
    await withTransport(capabilities, async ({ client, settings, store }) => {
        const owner = requireOwner(settings, 'add cache folders');
        const by = continuedBy(await readRegistrations(client, settings), name);
        if (by !== undefined) throw new DeviceAdminError(`${name} was restored: ${by} continues it, so it takes no cache folder`);
        const added = await skrynia.addCacheFolder(client, owner, skrynia.parseDeviceName(name),
            skrynia.DEFAULT_CACHE_CAP, pendingCacheGrants(store));
        if (skrynia.isCacheRoomError(added)) throw new DeviceAdminError(added.message);
    });
}

module.exports = {
    INVITATION_DAYS,
    addCacheFolder,
    addDevice,
    cacheStatusOf,
    continuedBy,
    isDeviceAdminError,
    listDevices,
    removeDevice,
};
