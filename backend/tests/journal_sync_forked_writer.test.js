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

/**
 * @param {*} device
 * @param {(liveDatabase: string) => void} act - Runs while the device's database is closed.
 */
async function whileStopped(device, act) {
    await device.interface._database.close();
    act(path.join(device.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH));
    device.interface = makeInterface(() => device);
    await device.interface.ensureInitialized();
}

const FORKED = /history forked|ahead of the source/;

describe("a device whose database was put back to an older copy", () => {
    // It writes again under its own writer identity, at record ids the other device
    // already holds with other content. How many records it has written since decides
    // whether its stream is shorter than, as long as, or longer than the lost one.
    test.each([1, 3, 6])("never synchronizes silently after %i new entries", async (added) => {
        const remote = await makeRemote();
        const a = await makeDevice("host-a", remote);
        await addEntry(a, "base");
        await sync(a);
        const b = await makeDevice("host-b", remote);
        await sync(b);
        await sync(a);
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
        try {
            await whileStopped(a, (live) => fs.cpSync(live, copy, { recursive: true }));
            for (const id of ["lost-1", "lost-2", "lost-3"]) {
                await addEntry(a, id);
            }
            await sync(a);
            await sync(b);
            expect(await entriesOf(b)).toEqual(["base", "lost-1", "lost-2", "lost-3"]);

            await whileStopped(a, (live) => {
                fs.rmSync(live, { recursive: true });
                fs.cpSync(copy, live, { recursive: true });
            });
            for (let index = 1; index <= added; index += 1) {
                await addEntry(a, "new-" + index);
            }
            // The other device's branch may not show the lost records yet, so the first
            // synchronization is not judged; it publishes what this device now holds.
            await sync(a).catch(() => undefined);
            for (let round = 0; round < 2; round += 1) {
                await expect(sync(b)).rejects.toThrow(FORKED);
                await expect(sync(a)).rejects.toThrow(FORKED);
            }
            expect(await entriesOf(b)).toEqual(["base", "lost-1", "lost-2", "lost-3"]);
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });
});
