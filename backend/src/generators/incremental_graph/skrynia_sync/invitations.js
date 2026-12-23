/**
 * Invitations an owner device wrote and still has to delete
 * (`docs/specs/skrynia-grants-and-devices.md`, "Joining", step 6).
 *
 * An invitation is deleted once the device it names has registered, or once it has
 * expired. Only the owner device that wrote it knows which invitation names which
 * device, because the invitation is sealed with the link's secret.
 */

const skrynia = require('../../../skrynia');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */

const PENDING = 'invitations-pending';

/**
 * @typedef {object} PendingInvitation
 * @property {string} key - The invitation's `vy-join/...` key.
 * @property {string} device - The device it names.
 * @property {string} expires - ISO time.
 */

/**
 * @param {LocalStore} store
 * @returns {Promise<Array<PendingInvitation>>}
 */
async function readPending(store) {
    const value = await store.readValue(PENDING);
    if (!Array.isArray(value)) return [];
    /** @type {Array<PendingInvitation>} */
    const pending = [];
    for (const item of value) {
        if (item === null || typeof item !== 'object') continue;
        const key = 'key' in item ? item.key : undefined;
        const device = 'device' in item ? item.device : undefined;
        const expires = 'expires' in item ? item.expires : undefined;
        if (typeof key === 'string' && typeof device === 'string' && typeof expires === 'string') {
            pending.push({ key, device, expires });
        }
    }
    return pending;
}

/**
 * Remember an invitation this device wrote.
 * @param {LocalStore} store
 * @param {PendingInvitation} invitation
 * @returns {Promise<void>}
 */
async function rememberInvitation(store, invitation) {
    await store.writeValue(PENDING, [...await readPending(store), invitation]);
}

/**
 * @param {GrantClient} client
 * @param {string} key
 * @returns {Promise<boolean>}
 */
async function exists(client, key) {
    try {
        await client.head(key);
        return true;
    } catch (error) {
        if (skrynia.isRefusal(error, 'object_not_found')) return false;
        throw error;
    }
}

/**
 * Delete each remembered invitation whose device has registered or that has expired.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {string} now - ISO time.
 * @returns {Promise<number>} - How many were deleted.
 */
async function cleanUpInvitations(client, settings, store, now) {
    const inviteToken = settings.inviteToken;
    const pending = await readPending(store);
    if (inviteToken === undefined || pending.length === 0) return 0;
    /** @type {Array<PendingInvitation>} */
    const kept = [];
    let deleted = 0;
    for (const invitation of pending) {
        const registered = await exists(client, skrynia.registrationKey(settings.root, skrynia.parseDeviceName(invitation.device)));
        if (!registered && now <= invitation.expires) {
            kept.push(invitation);
            continue;
        }
        try {
            await client.delete(inviteToken, invitation.key, undefined);
        } catch (error) {
            if (!skrynia.isRefusal(error, 'object_not_found')) throw error;
        }
        deleted += 1;
    }
    await store.writeValue(PENDING, kept);
    return deleted;
}

module.exports = {
    cleanUpInvitations,
    rememberInvitation,
};
