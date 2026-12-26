/**
 * Opening this installation's Skrynia transport.
 *
 * The transport is chosen by its local store: an installation whose working directory
 * holds the transport store (written by `volodyslav join`, or by the browser when it
 * opens an invitation) synchronizes through vau.place; any other installation uses Git.
 * The store is a Level database of its own, so the Volodyslav database never holds a
 * transport locator (`$id-4373538486707762`).
 */

const path = require('path');
const skrynia = require('../../../skrynia');
const { fromMilliseconds } = require('../../../datetime');
const { NotJoinedError } = require('./errors');

/** @typedef {import('../../../skrynia').GrantTransport} GrantTransport */
/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */

/** Where the transport store lives inside the working directory. */
const SKRYNIA_TRANSPORT_WORKING_PATH = 'skrynia-transport';

/**
 * @typedef {object} TransportCapabilities
 * @property {import('../../../environment').Environment} environment
 * @property {import('../../../filesystem/checker').FileChecker} checker
 * @property {import('../../../level_database').LevelDatabase} levelDatabase
 * @property {import('../../../sleeper').SleepCapability} sleeper
 * @property {GrantTransport} grantTransport
 */

/**
 * @param {Pick<TransportCapabilities, 'environment'>} capabilities
 * @returns {string}
 */
function transportStorePath(capabilities) {
    return path.join(capabilities.environment.workingDirectory(), SKRYNIA_TRANSPORT_WORKING_PATH);
}

/**
 * Whether this installation synchronizes through vau.place.
 * @param {Pick<TransportCapabilities, 'environment' | 'checker'>} capabilities
 * @returns {Promise<boolean>}
 */
async function isSkryniaTransportSelected(capabilities) {
    return (await capabilities.checker.directoryExists(transportStorePath(capabilities))) !== null;
}

/**
 * Open the transport store (creating it when absent).
 * @param {Pick<TransportCapabilities, 'environment' | 'levelDatabase'>} capabilities
 * @returns {Promise<LocalStore>}
 */
async function openTransportStore(capabilities) {
    /** @type {import('level').Level<string, unknown>} */
    const level = capabilities.levelDatabase.initialize(transportStorePath(capabilities));
    await level.open();
    return skrynia.makeLocalStore({
        get: (key) => level.get(key),
        put: (key, value) => level.put(key, value),
        del: (key) => level.del(key),
        batch: (operations) => level.batch(operations),
        iterator: (options) => level.iterator(options),
        close: () => level.close(),
    });
}

/**
 * @param {TransportCapabilities} capabilities
 * @param {TransportSettings} settings
 * @returns {GrantClient}
 */
function makeClient(capabilities, settings) {
    return skrynia.makeGrantClient({
        transport: capabilities.grantTransport,
        endpoint: settings.endpoint,
        programId: settings.programId,
        wait: (ms) => capabilities.sleeper.sleep('skrynia-grant-busy', fromMilliseconds(ms)),
    });
}

/**
 * The open transport of a joined installation.
 * @typedef {{ store: LocalStore, settings: TransportSettings, client: GrantClient }} JoinedTransport
 */

/**
 * Open the transport of a joined installation.
 * @param {TransportCapabilities} capabilities
 * @returns {Promise<JoinedTransport>}
 */
async function openJoinedTransport(capabilities) {
    const store = await openTransportStore(capabilities);
    try {
        const settings = await store.readSettings();
        if (settings === undefined) throw new NotJoinedError();
        return { store, settings, client: makeClient(capabilities, settings) };
    } catch (error) {
        await store.close();
        throw error;
    }
}

/**
 * Run `procedure` with `held`, a transport its caller keeps open, or with one opened for it
 * and closed after. A transport store is opened by one holder at a time, so a step that
 * runs inside a holder's work takes the holder's transport.
 * @template T
 * @param {TransportCapabilities} capabilities
 * @param {JoinedTransport | undefined} held
 * @param {(transport: JoinedTransport) => Promise<T>} procedure
 * @returns {Promise<T>}
 */
async function withJoinedTransport(capabilities, held, procedure) {
    if (held !== undefined) return await procedure(held);
    const transport = await openJoinedTransport(capabilities);
    try {
        return await procedure(transport);
    } finally {
        await transport.store.close();
    }
}

module.exports = {
    SKRYNIA_TRANSPORT_WORKING_PATH,
    isSkryniaTransportSelected,
    makeClient,
    openJoinedTransport,
    openTransportStore,
    transportStorePath,
    withJoinedTransport,
};
