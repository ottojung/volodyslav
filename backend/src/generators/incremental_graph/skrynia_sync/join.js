/**
 * Joining an installation to a Volodyslav folder from an invitation link
 * (`docs/specs/skrynia-grants-and-devices.md` §Joining a device, §Node installs).
 *
 * Joining saves the root, this device's folder name and its tokens in the transport
 * store, and nothing else: the folder is registered to this installation's writer at its
 * first synchronization (or, for a re-issued device, at its restore), because only then
 * does the writer exist. A folder registered to another writer refuses this installation,
 * so a link opened twice yields one device.
 */

const skrynia = require('../../../skrynia');
const { rememberInvitation } = require('./invitations');
const { makeClient, openTransportStore } = require('./transport');

/** @typedef {import('./transport').TransportCapabilities & { datetime: import('../../../datetime').Datetime }} JoinCapabilities */

class JoinError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = 'JoinError';
    }
}

/**
 * @param {unknown} object
 * @returns {object is JoinError}
 */
function isJoinError(object) {
    return object instanceof JoinError;
}

/**
 * @param {JoinCapabilities} capabilities
 * @param {string} link
 * @returns {Promise<import('../../../skrynia').TransportSettings>}
 */
async function joinWithInvitationLink(capabilities, link) {
    const parsed = skrynia.parseInvitationLink(link);
    const store = await openTransportStore(capabilities);
    try {
        if (await store.readSettings() !== undefined) {
            throw new JoinError('this installation has already joined a Volodyslav folder');
        }
        const reader = skrynia.makeGrantClient({
            transport: capabilities.grantTransport,
            endpoint: parsed.endpoint,
            programId: parsed.programId,
            wait: async () => undefined,
        });
        const invitation = await skrynia.readInvitation(reader, parsed.secret);
        if (capabilities.datetime.now().toISOString() > invitation.expires) {
            throw new JoinError('this invitation link has expired');
        }
        /** @type {import('../../../skrynia').TransportSettings} */
        const settings = {
            endpoint: parsed.endpoint,
            programId: parsed.programId,
            root: skrynia.parseRoot(invitation.root),
            device: skrynia.parseDeviceName(invitation.device),
            label: invitation.label,
            installation: skrynia.bytesToHex(skrynia.randomBytes(16)),
            tokens: invitation.tokens,
            ownerToken: invitation.owner ?? undefined,
            ownerGrantId: invitation.ownerGrantId ?? undefined,
            inviteToken: invitation.invite ?? undefined,
            restoreFrom: invitation.restoreFrom === null ? undefined : skrynia.parseDeviceName(invitation.restoreFrom),
            cache: undefined,
        };
        // A registration that already exists belongs to whoever opened this link first.
        const client = makeClient(capabilities, settings);
        try {
            await client.head(skrynia.registrationKey(settings.root, settings.device));
            throw new JoinError('this invitation link was already used by another installation');
        } catch (error) {
            if (!skrynia.isRefusal(error, 'object_not_found')) throw error;
        }
        await store.writeSettings(settings);
        if (settings.inviteToken !== undefined) {
            // An owner device can delete its own link once it has registered.
            await rememberInvitation(store, {
                key: skrynia.invitationKey(parsed.secret), device: settings.device.name, expires: invitation.expires,
            });
        }
        return settings;
    } finally {
        await store.close();
    }
}

module.exports = {
    isJoinError,
    joinWithInvitationLink,
};
