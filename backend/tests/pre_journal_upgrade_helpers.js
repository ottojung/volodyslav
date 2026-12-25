/**
 * Devices running the last deployed pre-Journal release, for the tests of their upgrade.
 *
 * `mock-pre-journal-snapshots/{phone,laptop}` are rendered databases that release wrote;
 * `pre_journal_upgrade.test.js` says what they hold.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const {
    makeRenderedSource, renderToFilesystem, scanFromFilesystem,
} = require("../src/generators/incremental_graph/database");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromMinutes } = require("../src/datetime/duration");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");


const SHARED = ["text shared 0", "text shared 2"];

/**
 * A bare remote which holds no branch of either device, so each device starts as a
 * fresh installation and the two meet only through synchronization. Each device's
 * branch is created after its installation, because synchronization checks it out.
 * @returns {Promise<string>}
 */
async function makeRemote() {
    return await pushEmptyBranch(null, "main");
}

/**
 * Push an empty commit as `branch` to `remote`, creating the bare remote first when
 * `remote` is null.
 * @param {string | null} existingRemote
 * @param {string} branch
 * @returns {Promise<string>}
 */
async function pushEmptyBranch(existingRemote, branch) {
    const capabilities = getMockedRootCapabilities();
    const remote = existingRemote ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "offline-entries-remote-")), "remote.git");
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "offline-entries-seed-"));
    const git = (/** @type {string[]} */ ...args) =>
        capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
    try {
        if (existingRemote === null) {
            await capabilities.git.call("init", "--bare", "--quiet", "--", remote);
        }
        await capabilities.git.call("init", "--quiet", "--initial-branch", branch, "--", workTree);
        await git("commit", "--quiet", "--allow-empty", "-m", "seed");
        await git("remote", "add", "origin", "--", remote);
        await git("push", "--quiet", "origin", branch);
    } finally {
        fs.rmSync(workTree, { recursive: true, force: true });
    }
    return remote;
}

/**
 * @param {*} device
 * @returns {string}
 */
function liveDatabase(device) {
    return path.join(device.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
}

/**
 * A stopped device whose database is the one the pre-Journal release left.
 * @param {string} hostname
 * @param {string} remote
 */
async function preJournalDevice(hostname, remote) {
    const device = getMockedRootCapabilities();
    stubLogger(device);
    stubEnvironment(device);
    stubDatetime(device);
    device.environment.hostname = () => hostname;
    device.environment.generatorsRepository = () => remote;
    device.datetime.setDateTime(fromISOString("2027-01-01T00:00:00.000Z"));
    ensureLiveDatabaseDirectory(device);
    fs.rmSync(liveDatabase(device), { recursive: true, force: true });
    const database = await getRootDatabase(device);
    await scanFromFilesystem(
        device,
        database,
        path.join(__dirname, "mock-pre-journal-snapshots", hostname, "r"),
        database.currentReplicaName()
    );
    await database.close();
    await publishSnapshot(device, remote);
    return device;
}

/**
 * Give the device the checkpoint repository and the remote branch the pre-Journal
 * release left: a clone whose last pushed commit is the rendered snapshot.
 * @param {*} device
 * @param {string} remote
 */
async function publishSnapshot(device, remote) {
    const hostname = device.environment.hostname();
    const branch = hostname + "-main";
    await pushEmptyBranch(remote, branch);
    const repository = path.join(device.environment.workingDirectory(), "generators-database");
    await device.git.call("clone", "--quiet", "--branch", branch, "--", remote, repository);
    await publishOldCheckpoint(device);
}

/**
 * Commit and push the device's rendered snapshot, as a synchronization by the pre-Journal
 * release does.
 * @param {*} device
 */
async function publishOldCheckpoint(device) {
    const rendered = path.join(checkpointRepository(device), "rendered", "r");
    fs.rmSync(rendered, { recursive: true, force: true });
    fs.cpSync(
        path.join(__dirname, "mock-pre-journal-snapshots", device.environment.hostname(), "r"),
        rendered,
        { recursive: true }
    );
    await commitCheckpoint(device);
}

/**
 * @param {*} device
 * @returns {string}
 */
function checkpointRepository(device) {
    return path.join(device.environment.workingDirectory(), "generators-database");
}

/** @param {*} device */
async function commitCheckpoint(device) {
    const git = (/** @type {string[]} */ ...args) =>
        device.git.call("-C", checkpointRepository(device), "-c", "user.name=v", "-c", "user.email=v", ...args);
    await git("add", "--all");
    await git("commit", "--quiet", "-m", "sync checkpoint");
    await git("push", "--quiet", "origin", device.environment.hostname() + "-main");
}

/**
 * Let the pre-Journal release work on a stopped device whose upgrade did not finish: it
 * replaces the graph and its version, and leaves the fingerprint and the Journal, which
 * it does not know, as they are. The graph it writes is the one of `snapshotHostname`,
 * modified now, with no fewer node numbers given out than before.
 * @param {*} device
 * @param {string} snapshotHostname
 */
async function useOldReleaseOnUnfinishedUpgrade(device, snapshotHostname) {
    const database = await getRootDatabase(device);
    const replica = database.currentReplicaName();
    const snapshot = makeRenderedSource(
        device, path.join(__dirname, "mock-pre-journal-snapshots", snapshotHostname, "r"), replica
    );
    const modifiedAt = device.datetime.now().toISOString();
    const numbersGivenOut = await database.getSchemaStorage().global.get("last_node_index");
    const rows = [];
    for await (const key of snapshot.listSourceKeys()) {
        const value = await snapshot.readSource(key);
        if (key.startsWith(`!${replica}!!timestamps!`)) {
            rows.push({ key, value: { ...value, modifiedAt } });
        } else if (key === `!${replica}!!global!last_node_index`) {
            rows.push({ key, value: Math.max(value, numbersGivenOut) });
        } else {
            rows.push({ key, value });
        }
    }
    const written = new Set(rows.map((row) => row.key));
    const kept = `!${replica}!!global!fingerprint`;
    const stale = [];
    for await (const key of database._rawKeysForSublevel(replica)) {
        if (!written.has(key) && !key.startsWith(`!${replica}!!journal!`)) {
            stale.push(key);
        }
    }
    await database._rawDeleteKeys(stale);
    await database._rawPutAll(rows.filter((row) => row.key !== kept));
    await database.close();
}

/**
 * Commit and push a stopped device's database as it is.
 * @param {*} device
 */
async function publishLiveDatabase(device) {
    const database = await getRootDatabase(device);
    await renderToFilesystem(
        device, database, path.join(checkpointRepository(device), "rendered", "r"), database.currentReplicaName()
    );
    await database.close();
    await commitCheckpoint(device);
}

/**
 * What a reset by the pre-Journal release does to the device's branch: a commit which
 * holds the other host's database, pushed before the live database is replaced.
 * @param {*} device
 * @param {string} hostname
 */
async function resetByOldRelease(device, hostname) {
    const git = (/** @type {string[]} */ ...args) =>
        device.git.call("-C", checkpointRepository(device), "-c", "user.name=v", "-c", "user.email=v", ...args);
    await git("fetch", "--quiet", "origin", `+refs/heads/${hostname}-main:refs/remotes/origin/${hostname}-main`);
    await git("read-tree", "--quiet", "--reset", "-u", `origin/${hostname}-main`);
    await git("commit", "--quiet", "-m", `Merge-like reset to origin/${hostname}-main`);
    await git("push", "--quiet", "origin", device.environment.hostname() + "-main");
}

/**
 * Make a device run another release of the application from its next start on.
 * @param {*} device
 * @param {string} version
 */
function runRelease(device, version) {
    const instantiate = device.checker.instantiate.bind(device.checker);
    const readFileAsText = device.reader.readFileAsText.bind(device.reader);
    device.checker.instantiate = async (/** @type {string} */ p) =>
        (String(p).endsWith("VERSION") ? { path: String(p) } : instantiate(p));
    device.reader.readFileAsText = async (/** @type {string} */ p) =>
        (String(p).endsWith("VERSION") ? version : readFileAsText(p));
}

/** @param {*} device */
async function start(device) {
    device.interface = makeInterface(() => device);
    await device.interface.ensureInitialized();
}

/** @param {*} device */
async function stop(device) {
    await device.interface._database.close();
}

/**
 * @param {*} device
 * @param {string} text
 */
async function addEntry(device, text) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await transaction(device, async (storage) => {
        storage.addEntry({
            id: eventId.make(device),
            date: device.datetime.now(),
            original: text,
            input: text,
            creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
        }, []);
    });
}

/** @param {*} device */
async function sync(device) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await device.interface.synchronizeDatabase();
}

/**
 * The texts of the entries the device shows, sorted.
 * @param {*} device
 * @returns {Promise<Array<string>>}
 */
async function shownOn(device) {
    /** @type {Array<string>} */
    const texts = [];
    for await (const entry of device.interface.getSortedEvents("dateDescending")) {
        texts.push(entry.input);
    }
    return texts.sort();
}

module.exports = {
    SHARED,
    addEntry,
    checkpointRepository,
    commitCheckpoint,
    liveDatabase,
    makeRemote,
    preJournalDevice,
    publishLiveDatabase,
    publishOldCheckpoint,
    resetByOldRelease,
    runRelease,
    shownOn,
    start,
    stop,
    sync,
    useOldReleaseOnUnfinishedUpgrade,
};
