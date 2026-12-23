/**
 * Device registrations `R/dev/<device>` (`docs/specs/skrynia-store-layout.md`).
 *
 * A registration binds a device folder to one Journal writer and is written once, with
 * `create`, so the first installation to register a folder owns it. Opening the same
 * invitation twice, or the same restore link in two browsers, therefore yields exactly
 * one writer per folder.
 */

const skrynia = require('../../../skrynia');
const { WriterMismatchError } = require('./errors');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */

/**
 * The registration of this device's folder, read from the store (never cached, because
 * deciding ownership must see what the store holds now).
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @returns {Promise<{ writer: string, installation: string } | undefined>}
 */
async function readOwnRegistration(client, settings) {
    try {
        const { value } = await client.get(skrynia.registrationKey(settings.root, settings.device));
        const parsed = JSON.parse(skrynia.fromUtf8(value));
        const writer = parsed !== null && typeof parsed === 'object' ? Reflect.get(parsed, 'writer') : undefined;
        const installation = parsed !== null && typeof parsed === 'object' ? Reflect.get(parsed, 'installation') : undefined;
        if (typeof writer !== 'string' || typeof installation !== 'string') {
            throw new WriterMismatchError(settings.device.name, '(malformed registration)', '');
        }
        return { writer, installation };
    } catch (error) {
        if (skrynia.isRefusal(error, 'object_not_found')) return undefined;
        throw error;
    }
}

/**
 * Register this device's folder to `writer` and this installation, or confirm it
 * already is. A folder registered to another writer, or to the same writer by another
 * installation (the same restore link opened twice), refuses this installation.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {string} writer
 * @param {string} joinedAt - ISO time of registration.
 * @returns {Promise<void>}
 */
async function claimRegistration(client, settings, store, writer, joinedAt) {
    const mine = () => ({ writer, installation: settings.installation });
    /** @param {{ writer: string, installation: string } | undefined} found */
    const isMine = (found) => found !== undefined && found.writer === writer && found.installation === settings.installation;
    let found = await readOwnRegistration(client, settings);
    if (found === undefined) {
        const body = skrynia.utf8(JSON.stringify({
            format: 1, device: settings.device.name, label: settings.label, joined: joinedAt, ...mine(),
        }));
        try {
            await skrynia.createImmutable(client, settings.tokens.reg, skrynia.registrationKey(settings.root, settings.device), body);
        } catch (error) {
            if (!skrynia.isImmutableObjectConflictError(error)) throw error;
            // Another installation registered this folder first; what it wrote decides.
        }
        found = await readOwnRegistration(client, settings);
    }
    if (!isMine(found)) {
        throw new WriterMismatchError(settings.device.name, found === undefined ? '(unregistered)' :
            found.writer + (found.writer === writer ? ' in another installation' : ''), writer);
    }
    await store.writeWriterOf(settings.device.name, writer);
}

module.exports = {
    claimRegistration,
};
