/**
 * A Volodyslav installation on an in-memory grant service, for tests.
 *
 * `makeSkryniaWorld()` makes one memory store, runs the operator's first installation
 * (root, app grant, invitation grant) and keeps an owner view of it, so tests can add
 * devices through invitation links exactly as an owner device does. `joinHost` joins
 * a test host's capabilities through such a link.
 */

const skrynia = require("../src/skrynia");
const { skryniaSync } = require("../src/generators/incremental_graph");

const ENDPOINT = "https://vau.place/_skrynia/";
const APP_URL = "https://vau.place/a/volodyslav/";
const PROGRAM_ID = "ab".repeat(32);
const EXPIRES = "2999-01-01T00:00:00.000Z";

/**
 * @param {{ faults?: import('../src/skrynia/memory_store').FaultInjector }} [options]
 */
async function makeSkryniaWorld(options = {}) {
    const store = skrynia.makeMemoryGrantStore(options);
    const client = skrynia.makeGrantClient({
        transport: store.transport, endpoint: ENDPOINT, programId: PROGRAM_ID, wait: async () => undefined,
    });
    const install = await skrynia.setupInstallation(client, store.rootUserToken, {
        maxBytes: 1024 * 1024 * 1024 * 1024, maxObjects: 100000000,
    });
    /** An owner view: what an owner device's settings carry, enough to add devices. */
    const owner = {
        endpoint: ENDPOINT,
        programId: PROGRAM_ID,
        root: install.root,
        device: skrynia.parseDeviceName("ownerownerownerx"),
        label: "owner",
        installation: "",
        tokens: { own: "", reg: "", media: "", jobs: "", read: "" },
        ownerToken: install.app.ownerToken,
        ownerGrantId: install.app.issued.grantId,
        inviteToken: install.invite.token,
        restoreFrom: undefined,
        cache: undefined,
    };
    /**
     * @param {string} label
     * @param {{ restoreFrom?: import('../src/skrynia').DeviceName, owner?: boolean, browser?: boolean }} [extra]
     */
    const invite = async (label, extra = {}) =>
        await skrynia.inviteDevice(client, owner, { appUrl: APP_URL, label, expires: EXPIRES, browser: false, ...extra });
    return { store, client, install, owner, invite };
}

/**
 * Join `capabilities` (a test host) to `world` as a new device named `label`. Its media
 * library becomes one held in memory, unless `keepMediaLibrary` keeps the host's own.
 * @param {*} capabilities
 * @param {Awaited<ReturnType<typeof makeSkryniaWorld>>} world
 * @param {string} label
 * @param {{ restoreFrom?: import('../src/skrynia').DeviceName, owner?: boolean, keepMediaLibrary?: boolean }} [extra]
 */
async function joinHost(capabilities, world, label, extra = {}) {
    const { keepMediaLibrary = false, ...invitation } = extra;
    capabilities.grantTransport = world.store.transport;
    if (!keepMediaLibrary) capabilities.mediaLibrary = makeMemoryMediaLibrary();
    const browser = capabilities.levelDatabase.databaseKind === "browser";
    const { link, device } = await world.invite(label, { browser, ...invitation });
    await skryniaSync.joinWithInvitationLink(capabilities, link);
    return { link, device };
}

/** A media library held in memory. */
function makeMemoryMediaLibrary() {
    /** @type {Map<string, { item: import('../src/skrynia').MediaItem, bytes: Uint8Array, original: boolean }>} */
    const files = new Map();
    /** @param {import('../src/skrynia').MediaItem} item */
    const keyOf = (item) => [item.month, item.day, item.eventId, item.filename].join("/");
    return {
        files,
        /** @param {import('../src/skrynia').MediaItem} item @param {Uint8Array} bytes */
        add(item, bytes) { files.set(keyOf(item), { item, bytes, original: true }); },
        async list() { return [...files.values()].filter((f) => f.original).map((f) => f.item); },
        /** @param {import('../src/skrynia').MediaItem} item */
        async read(item) { return files.get(keyOf(item))?.bytes; },
        /** @param {import('../src/skrynia').MediaItem} item @param {Uint8Array} bytes */
        async keep(item, bytes) { files.set(keyOf(item), { item, bytes, original: false }); },
    };
}

/**
 * The merge rules of a test graph with no merge nodes, for the Journal fronts.
 * @type {import('../src/generators/incremental_graph').MergeOf}
 */
const NO_MERGE_RULES = () => undefined;

/**
 * The synchronization fronts `synchronizeSkryniaNoLock` takes, with `mergeOf`.
 * @param {import('../src/generators/incremental_graph').MergeOf} [mergeOf]
 */
function skryniaSyncOptions(mergeOf = NO_MERGE_RULES) {
    const { isSourceSnapshotIncorporated, syncJournalReceiverFromHeld } = require("../src/generators/incremental_graph");
    return {
        journalSourceIncorporated: isSourceSnapshotIncorporated,
        journalSyncFromHeld: (request) => syncJournalReceiverFromHeld({ ...request, mergeOf }),
    };
}

module.exports = {
    NO_MERGE_RULES,
    skryniaSyncOptions,
    APP_URL,
    ENDPOINT,
    PROGRAM_ID,
    joinHost,
    makeMemoryMediaLibrary,
    makeSkryniaWorld,
};
