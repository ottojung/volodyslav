/**
 * Finding and pinning peers (`docs/specs/skrynia-journal-sync.md` §Read peers, steps 1-2).
 *
 * A peer is pinned by reading its state object once. The pin is refused when the
 * state does not belong to the folder it is in, when its committed writer state and
 * its coverage disagree, or when it went back or forked relative to the last state
 * this device saw from it.
 */

const skrynia = require('../../../skrynia');
const { PeerRegressError, StoreIntegrityError } = require('./errors');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').DeviceName} DeviceName */
/** @typedef {import('./peer_reader').PinnedPeer} PinnedPeer */

/**
 * Whether an owner device disconnected `device`: its `R/admin/<device>` carries the
 * `removed` mark, which every holder of `R` can read. A mark that can't be read (no admin
 * object, one that does not parse, or no answer just now) reads as connected, so that
 * peer is tried as any other and a failure of it is recorded with the others.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {DeviceName} device
 * @returns {Promise<boolean>}
 */
async function isDisconnected(client, settings, device) {
    try {
        return (await skrynia.readDeviceAdmin(client, settings.root, device)).removed;
    } catch {
        return false;
    }
}

/**
 * Every registered device except this one and the disconnected ones. A disconnected
 * device does not exist for synchronization and reset: its folder stays on vau.place,
 * and the records other devices already imported from it stay theirs.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @returns {Promise<Array<DeviceName>>}
 */
async function listPeers(client, settings) {
    const keys = await skrynia.listAll(client, settings.tokens.read, skrynia.registrationsScope(settings.root));
    const registered = keys.flatMap((key) => {
        const device = skrynia.deviceOfRegistrationKey(settings.root, key);
        return device === undefined || device.name === settings.device.name ? [] : [device];
    });
    const marks = await Promise.all(registered.map((device) => isDisconnected(client, settings, device)));
    return registered.filter((_device, index) => !marks[index]);
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function fields(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = v;
    return out;
}

/**
 * The writer a device folder is registered to, read once and then cached.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {DeviceName} device
 * @returns {Promise<string | undefined>} - `undefined` when the registration is absent.
 */
async function registeredWriter(client, settings, store, device) {
    const cached = await store.readWriterOf(device.name);
    if (cached !== undefined) return cached;
    try {
        const { value } = await client.get(skrynia.registrationKey(settings.root, device));
        const writer = fields(JSON.parse(skrynia.fromUtf8(value)))['writer'];
        if (typeof writer !== 'string') throw new StoreIntegrityError('registration of ' + device.name + ' has no writer');
        await store.writeWriterOf(device.name, writer);
        return writer;
    } catch (error) {
        if (skrynia.isRefusal(error, 'object_not_found')) return undefined;
        throw error;
    }
}

/**
 * Check that every coverage end equals the committed frontier entry it describes.
 * @param {DeviceName} device
 * @param {import('../../../skrynia').DeviceState} state
 */
function checkCoverageAgainstWriterState(device, state) {
    const frontier = fields(JSON.parse(state.writerState))['committedFrontier'];
    if (!Array.isArray(frontier)) throw new StoreIntegrityError('state of ' + device.name + ' has no committed frontier');
    /** @type {Map<string, string>} */
    const committed = new Map();
    for (const entry of frontier) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
            throw new StoreIntegrityError('state of ' + device.name + ' has a malformed committed frontier');
        }
        if (entry[1] !== '0') committed.set(entry[0], entry[1]);
    }
    const covered = Object.keys(state.authors);
    if (covered.length !== committed.size) {
        throw new StoreIntegrityError('state of ' + device.name + ' covers other writers than its committed frontier');
    }
    for (const author of covered) {
        if (committed.get(author) !== state.authors[author]?.end) {
            throw new StoreIntegrityError('state of ' + device.name + ' covers ' + author + ' to another end than it committed');
        }
    }
}

/**
 * Pin one peer.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {DeviceName} device
 * @returns {Promise<PinnedPeer | 'absent'>}
 */
async function pinPeer(client, settings, store, device) {
    /** @type {Uint8Array} */
    let bytes;
    try {
        bytes = (await client.get(skrynia.stateKey(settings.root, device))).value;
    } catch (error) {
        if (skrynia.isRefusal(error, 'object_not_found')) return 'absent';
        throw error;
    }
    const sha = skrynia.sha256Hex(bytes);
    /** @type {import('../../../skrynia').DeviceState} */
    let state;
    try {
        state = skrynia.parseDeviceState(bytes);
    } catch (error) {
        throw new StoreIntegrityError('state of ' + device.name + ': ' + (error instanceof Error ? error.message : String(error)));
    }
    if (state.device !== device.name) throw new StoreIntegrityError('state of ' + device.name + ' names device ' + state.device);
    const writer = await registeredWriter(client, settings, store, device);
    if (writer !== state.fingerprint) {
        throw new StoreIntegrityError('state of ' + device.name + ' is written by ' + state.fingerprint + ', not its registered writer');
    }
    checkCoverageAgainstWriterState(device, state);
    const seen = await store.readPeerSeen(device.name);
    if (seen !== undefined && (state.counter < seen.counter || (state.counter === seen.counter && sha !== seen.sha))) {
        throw new PeerRegressError(device.name,
            `its state went from ${seen.counter} to ${state.counter}${state.counter === seen.counter ? ' with other bytes' : ''}`);
    }
    return { device, state, sha };
}

/**
 * The name a device's registration gives it, as the Devices page shows it, or its
 * folder's name when the registration can't be read or names none.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {DeviceName} device
 * @returns {Promise<string>}
 */
async function labelOf(client, settings, device) {
    try {
        const { value } = await client.get(skrynia.registrationKey(settings.root, device));
        const label = fields(JSON.parse(skrynia.fromUtf8(value)))['label'];
        return typeof label === 'string' && label !== '' ? label : device.name;
    } catch {
        return device.name;
    }
}

module.exports = {
    isDisconnected,
    labelOf,
    listPeers,
    pinPeer,
    registeredWriter,
};
