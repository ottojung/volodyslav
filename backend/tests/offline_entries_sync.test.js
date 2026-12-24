/**
 * Entries added on two devices while they are offline from each other.
 *
 * Each device adds an entry through the entry transaction (`event_log_storage`), which
 * merges just that entry into the entry list (`all_events`) as one merge record. The
 * devices then synchronize through the shipped path: `Interface.synchronizeDatabase`,
 * one shared bare Git remote, and the Journal synchronization.
 *
 * Both entries must be in the list on both devices afterwards. Before merge records
 * (#1739) the list was written whole, and synchronization kept only the list with the
 * greater authority, so one of the two entries was lost.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

/**
 * @param {string} id
 * @returns {object}
 */
function makeEvent(id) {
    return {
        id: eventId.fromString(id),
        date: fromISOString("2024-01-01T00:00:00.000Z"),
        original: "text " + id,
        input: "text " + id,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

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
 * @param {string} hostname
 * @param {string} remote
 */
async function makeDevice(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.deleter.deleteDirectory(
        path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
    );
    const emptyDb = await getRootDatabase(capabilities);
    await emptyDb.close();
    capabilities.interface = makeInterface(() => capabilities);
    await capabilities.interface.ensureInitialized();
    await pushEmptyBranch(remote, hostname + "-main");
    return capabilities;
}

/**
 * @param {*} device
 * @param {string} id
 */
async function addEntry(device, id) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await transaction(device, async (storage) => {
        storage.addEntry(makeEvent(id), []);
    });
}

/**
 * @param {*} device
 */
async function sync(device) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await device.interface.synchronizeDatabase();
}

/**
 * @param {*} device
 * @returns {Promise<Array<string>>}
 */
async function entriesOf(device) {
    const events = await device.interface.getAllEvents();
    return events.map((/** @type {*} */ event) => eventId.toString(event.id)).sort();
}

describe("entries added on two devices while offline", () => {
    test("both entries are in the list on both devices after they synchronize", async () => {
        const remote = await makeRemote();
        const a = await makeDevice("host-a", remote);
        await addEntry(a, "first");
        await sync(a);
        const b = await makeDevice("host-b", remote);
        await sync(b);
        await sync(a);
        expect(await entriesOf(b)).toEqual(["first"]);

        // Both are offline from each other and each adds one entry.
        await addEntry(a, "from-a");
        await addEntry(b, "from-b");

        for (let round = 0; round < 2; round += 1) {
            await sync(a);
            await sync(b);
        }
        expect(await entriesOf(a)).toEqual(["first", "from-a", "from-b"]);
        expect(await entriesOf(b)).toEqual(["first", "from-a", "from-b"]);
    });
});
