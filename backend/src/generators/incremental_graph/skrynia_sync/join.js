/**
 * Joining an installation to a Volodyslav folder from an invitation link
 * (`docs/specs/skrynia-grants-and-devices.md` §Joining a device, §Node installs).
 *
 * Joining saves the root, this device's folder name and its tokens in the transport
 * store, and nothing else: the folder is registered to this installation's writer at its
 * first synchronization (or, for a re-issued device, at its restore), because only then
 * does the writer exist. A folder registered to another writer refuses this installation,
 * so a link opened twice yields one device.
 *
 * Nothing is written until the invitation was read and checked, and the store is written
 * beside its place and gets its name only once it holds the settings, so a join that
 * fails, offline or killed halfway, leaves this installation as it was: not joined, and
 * able to open the link again.
 */

const skrynia = require('../../../skrynia');
const { rememberInvitation } = require('./invitations');
const { isSkryniaTransportSelected, makeClient, openTransportStore, transportStorePath } = require('./transport');

/**
 * @typedef {import('./transport').TransportCapabilities & {
 *   datetime: import('../../../datetime').Datetime,
 *   mover: import('../../../filesystem/mover').FileMover,
 *   deleter: import('../../../filesystem/deleter').FileDeleter,
 * }} JoinCapabilities
 */

/**
 * Why a link was not opened, for the page to say in plain words: this installation has
 * joined already, the link has expired, or another installation opened it first.
 * @typedef {'already-joined' | 'expired' | 'used'} JoinRefusal
 */

class JoinError extends Error {
    /**
     * @param {JoinRefusal} reason
     * @param {string} message
     */
    constructor(reason, message) {
        super(message);
        this.name = 'JoinError';
        this.reason = reason;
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
 * Refuse to join an installation that has joined. A transport store that holds no
 * settings is what a join of an earlier release left when it failed after creating the
 * store: it holds nothing, and is removed.
 * @param {JoinCapabilities} capabilities
 * @returns {Promise<void>}
 */
async function refuseIfJoined(capabilities) {
    if (!(await isSkryniaTransportSelected(capabilities))) return;
    const store = await openTransportStore(capabilities);
    let joined;
    try {
        joined = await store.readSettings() !== undefined;
    } finally {
        await store.close();
    }
    if (joined) throw new JoinError('already-joined', 'this installation has already joined a Volodyslav folder');
    await capabilities.deleter.deleteDirectory(transportStorePath(capabilities));
}

/**
 * Write the transport store of a join beside its place, and give it its name once it
 * holds everything, so it appears whole or not at all. One a killed join left there is
 * discarded first.
 * @param {JoinCapabilities} capabilities
 * @param {import('../../../skrynia').TransportSettings} settings
 * @param {{ key: string, device: string, expires: string } | undefined} invitation - The link an owner device may delete once it has registered.
 * @returns {Promise<void>}
 */
async function writeJoinedStore(capabilities, settings, invitation) {
    const place = transportStorePath(capabilities);
    const staging = place + '.joining';
    if ((await capabilities.checker.directoryExists(staging)) !== null) {
        await capabilities.deleter.deleteDirectory(staging);
    }
    const store = await openTransportStore(capabilities, staging);
    try {
        await store.writeSettings(settings);
        if (invitation !== undefined) await rememberInvitation(store, invitation);
    } finally {
        await store.close();
    }
    await capabilities.mover.moveDirectory(staging, place);
}

/**
 * @param {JoinCapabilities} capabilities
 * @param {string} link
 * @returns {Promise<import('../../../skrynia').TransportSettings>}
 */
async function joinWithInvitationLink(capabilities, link) {
    const parsed = skrynia.parseInvitationLink(link);
    await refuseIfJoined(capabilities);
    const reader = skrynia.makeGrantClient({
        transport: capabilities.grantTransport,
        endpoint: parsed.endpoint,
        programId: parsed.programId,
        wait: async () => undefined,
    });
    const invitation = await skrynia.readInvitation(reader, parsed.secret);
    if (capabilities.datetime.now().toISOString() > invitation.expires) {
        throw new JoinError('expired', 'this invitation link has expired');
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
        throw new JoinError('used', 'this invitation link was already used by another installation');
    } catch (error) {
        if (!skrynia.isRefusal(error, 'object_not_found')) throw error;
    }
    // An owner device can delete its own link once it has registered.
    const remembered = settings.inviteToken === undefined ? undefined
        : { key: skrynia.invitationKey(parsed.secret), device: settings.device.name, expires: invitation.expires };
    await writeJoinedStore(capabilities, settings, remembered);
    return settings;
}

module.exports = {
    isJoinError,
    joinWithInvitationLink,
};
