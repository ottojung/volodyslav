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

/** @typedef {import('level').Level<string, unknown>} StoreLevel */

/**
 * The transport store's one connection in this process, and how many holders use it.
 * @typedef {object} SharedStore
 * @property {Promise<StoreLevel>} opened
 * @property {number} holders
 */

/**
 * The open connections, and the connections being closed, by database capability and
 * store location: an engine's tests run several engines in one process, each with its
 * own databases.
 * @type {WeakMap<object, { open: Map<string, SharedStore>, closing: Map<string, Promise<void>> }>}
 */
const connections = new WeakMap();

/**
 * @param {Pick<TransportCapabilities, 'levelDatabase'>} capabilities
 * @returns {{ open: Map<string, SharedStore>, closing: Map<string, Promise<void>> }}
 */
function connectionsOf(capabilities) {
    const known = connections.get(capabilities.levelDatabase);
    if (known !== undefined) return known;
    const made = { open: new Map(), closing: new Map() };
    connections.set(capabilities.levelDatabase, made);
    return made;
}

/**
 * Take a holder's share of the store's connection, opening it when no holder has it.
 * A connection being closed is waited for first, since a Level database opens once.
 * @param {Pick<TransportCapabilities, 'environment' | 'levelDatabase'>} capabilities
 * @param {string} location
 * @returns {SharedStore}
 */
function shareOf(capabilities, location) {
    const { open, closing } = connectionsOf(capabilities);
    const known = open.get(location);
    if (known !== undefined) return known;
    const before = closing.get(location) ?? Promise.resolve();
    /** @type {SharedStore} */
    const made = {
        holders: 0,
        opened: before.then(async () => {
            /** @type {StoreLevel} */
            const level = capabilities.levelDatabase.initialize(location);
            await level.open();
            return level;
        }),
    };
    open.set(location, made);
    made.opened.catch(() => { if (open.get(location) === made) open.delete(location); });
    return made;
}

/**
 * Open the transport store (creating it when absent).
 *
 * The store may have several holders at once: a drop pass keeps it open while it
 * uploads, with no lock held, and a synchronization, a pull's fetch or a page's read
 * may open it meanwhile. In a browser each tab's engine could open its own IndexedDB
 * connection anyway; inside one engine the holders share one connection, which is
 * closed when the last of them closes its store, so a Level database that opens only
 * once (Node's, in tests) never sees a second open. Every write is one `put`, `del` or
 * `batch`, so holders see each other's writes whole.
 * @param {Pick<TransportCapabilities, 'environment' | 'levelDatabase'>} capabilities
 * @param {string} [location] - Where the store is, when not at its place: a join writes it
 *   beside it first (`join.js`).
 * @returns {Promise<LocalStore>}
 */
async function openTransportStore(capabilities, location = transportStorePath(capabilities)) {
    const { open, closing } = connectionsOf(capabilities);
    const share = shareOf(capabilities, location);
    share.holders += 1;
    /** @type {StoreLevel} */
    let level;
    try {
        level = await share.opened;
    } catch (error) {
        share.holders -= 1;
        throw error;
    }
    let closed = false;
    const close = async () => {
        if (closed) return;
        closed = true;
        share.holders -= 1;
        if (share.holders > 0) return;
        if (open.get(location) === share) open.delete(location);
        const closingNow = level.close();
        const settled = closingNow.then(() => undefined, () => undefined);
        closing.set(location, settled);
        settled.then(() => { if (closing.get(location) === settled) closing.delete(location); });
        await closingNow;
    };
    return skrynia.makeLocalStore({
        get: (key) => level.get(key),
        put: (key, value) => level.put(key, value),
        del: (key) => level.del(key),
        batch: (operations) => level.batch(operations),
        iterator: (options) => level.iterator(options),
        close,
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
 * and closed after. A step that runs inside a holder's work takes the holder's transport,
 * which saves opening it again (`openTransportStore`).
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
