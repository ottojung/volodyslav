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
 * @param {(workingDirectory: string) => Promise<void> | void} act - Runs while the device
 *   is stopped.
 */
async function whileStopped(device, act) {
    await device.interface._database.close();
    await act(device.environment.workingDirectory());
    device.interface = makeInterface(() => device);
    await device.interface.ensureInitialized();
}

/**
 * Two devices in step at the entry "base", and then three more entries of the first,
 * which the second has received.
 * @param {(a: *, remote: string) => Promise<void>} remember - Runs while both hold only "base".
 */
async function devicesAfterLaterEntries(remember) {
    const remote = await makeRemote();
    const a = await makeDevice("host-a", remote);
    await addEntry(a, "base");
    await sync(a);
    const b = await makeDevice("host-b", remote);
    await sync(b);
    await sync(a);
    await remember(a, remote);
    for (const id of ["later-1", "later-2", "later-3"]) {
        await addEntry(a, id);
    }
    await sync(a);
    await sync(b);
    expect(await entriesOf(b)).toEqual(ALL_LATER);
    return { a, b, remote };
}

/**
 * @param {*} device
 * @param {number} count
 */
async function addNewEntries(device, count) {
    for (let index = 1; index <= count; index += 1) {
        await addEntry(device, "new-" + index);
    }
}

const FORKED = /history forked|ahead of the source/;
const ALL_LATER = ["base", "later-1", "later-2", "later-3"];

// The device writes again under its own writer identity, at record ids the other device
// already holds with other content. How many records it has written since decides whether
// its stream is shorter than, as long as, or longer than the one the other device holds.
describe("a device put back to an older state", () => {
    test("does not save an older database over its own Git branch, and recovers from it", async () => {
        const copy = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
        try {
            const { a, b } = await devicesAfterLaterEntries(async (device) => {
                await whileStopped(device, (directory) =>
                    fs.cpSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), copy, { recursive: true }));
            });
            await whileStopped(a, (directory) => {
                fs.rmSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
                fs.cpSync(copy, path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
            });
            await addNewEntries(a, 3);
            await expect(sync(a)).rejects.toThrow(/older copy than the one this host already saved/);
            await expect(sync(a)).rejects.toThrow(/older copy than the one this host already saved/);
            await sync(b);
            expect(await entriesOf(b)).toEqual(ALL_LATER);

            await whileStopped(a, (directory) =>
                fs.rmSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true }));
            expect(await entriesOf(a)).toEqual(ALL_LATER);
            await addEntry(a, "after");
            await sync(a);
            await sync(b);
            expect(await entriesOf(b)).toEqual(["after", ...ALL_LATER]);
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });

    test.each([1, 6])("reports the fork on both devices when its Git branch was put back too, after %i new entries", async (added) => {
        let older = "";
        const { a, b, remote } = await devicesAfterLaterEntries(async (device, origin) => {
            older = (await device.git.call("-C", origin, "rev-parse", "refs/heads/host-a-main")).stdout.trim();
        });
        await whileStopped(a, async (directory) => {
            await a.git.call("-C", remote, "update-ref", "refs/heads/host-a-main", older);
            fs.rmSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
            fs.rmSync(path.join(directory, "generators-database"), { recursive: true });
        });
        expect(await entriesOf(a)).toEqual(["base"]);
        await addNewEntries(a, added);
        for (let round = 0; round < 2; round += 1) {
            await expect(sync(a)).rejects.toThrow(FORKED);
            await expect(sync(b)).rejects.toThrow(FORKED);
        }
        expect(await entriesOf(b)).toEqual(ALL_LATER);
    });
});
