/**
 * The devices of this installation's folder: list, add, restore and remove
 * (`docs/specs/skrynia-grants-and-devices.md`). Used by the command line and by the
 * devices route, so a browser owner device can add devices too.
 */

const skrynia = require('../../../skrynia');
const { fromDays } = require('../../../datetime');
const { openJoinedTransport } = require('./transport');
const { rememberInvitation } = require('./invitations');

/** @typedef {import('./transport').TransportCapabilities & { datetime: import('../../../datetime').Datetime }} DeviceAdminCapabilities */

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
 */
function requireOwner(settings, what) {
    if (settings.ownerToken === undefined || settings.inviteToken === undefined) {
        throw new DeviceAdminError('only an owner device can ' + what);
    }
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
 */

/**
 * @param {DeviceAdminCapabilities} capabilities
 * @returns {Promise<{ owner: boolean, devices: Array<DeviceListing> }>}
 */
async function listDevices(capabilities) {
    return await withTransport(capabilities, async ({ client, settings }) => {
        const keys = await skrynia.listAll(client, settings.tokens.read, skrynia.registrationsScope(settings.root));
        /** @type {Array<DeviceListing>} */
        const devices = [];
        for (const key of keys) {
            /** @type {unknown} */
            const registration = JSON.parse(skrynia.fromUtf8((await client.get(key)).value));
            const fields = registration !== null && typeof registration === 'object' ? registration : {};
            const device = 'device' in fields ? String(fields.device) : key.slice(key.lastIndexOf('/') + 1);
            const label = 'label' in fields ? String(fields.label) : '';
            devices.push({ device, label, self: device === settings.device.name });
        }
        return { owner: settings.inviteToken !== undefined, devices };
    });
}

/**
 * On an owner device: an invitation link for a new device, or, with `restoreFrom`, for
 * one that continues a lost device's writer.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {{ appUrl: string, label: string, owner?: boolean, restoreFrom?: string }} request
 * @returns {Promise<{ link: string, device: string, expires: string }>}
 */
async function addDevice(capabilities, request) {
    return await withTransport(capabilities, async ({ client, settings, store }) => {
        requireOwner(settings, 'add devices');
        if (request.label.trim() === '') throw new DeviceAdminError('a new device needs a name');
        const expires = capabilities.datetime.now().advance(fromDays(INVITATION_DAYS)).toISOString();
        const { link, device, invitationKey } = await skrynia.inviteDevice(client, settings, {
            appUrl: request.appUrl, label: request.label, expires, owner: request.owner === true,
            restoreFrom: request.restoreFrom === undefined ? undefined : skrynia.parseDeviceName(request.restoreFrom),
        });
        // Deleted by this device's synchronization once the new device registers.
        await rememberInvitation(store, { key: invitationKey, device: device.name, expires });
        return { link, device: device.name, expires };
    });
}

/**
 * On an owner device: stop a device writing. Its records stay readable.
 * @param {DeviceAdminCapabilities} capabilities
 * @param {string} name
 * @returns {Promise<void>}
 */
async function removeDevice(capabilities, name) {
    await withTransport(capabilities, async ({ client, settings }) => {
        requireOwner(settings, 'remove devices');
        if (name === settings.device.name) throw new DeviceAdminError('this device cannot remove itself');
        await skrynia.removeDevice(client, await skrynia.readDeviceIssuers(client, settings.root, skrynia.parseDeviceName(name)));
    });
}

module.exports = {
    INVITATION_DAYS,
    addDevice,
    isDeviceAdminError,
    listDevices,
    removeDevice,
};
