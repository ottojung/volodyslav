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
 * Add an entry and look at it, which makes a node of its own for the entry. The last
 * record written then only says how many nodes the device has made.
 * @param {*} device
 * @param {string} id
 */
async function addAndOpenEntry(device, id) {
    await addEntry(device, id);
    await device.interface.getEvent(id);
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

const FORKED = /history forked|the database is an older copy/;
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

    test.each([1, 6])("reports the fork on both devices when its Git branch was put back too, and says how to go on, after %i new entries", async (added) => {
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

        await expect(sync(a)).rejects.toThrow(/start as a new one|starts empty, as a new one/);
        await whileStopped(a, async (directory) => {
            for (const name of [LIVE_DATABASE_WORKING_PATH, "generators-database"]) {
                fs.renameSync(path.join(directory, name), path.join(directory, name + ".moved"));
            }
            await a.git.call("-C", remote, "branch", "-m", "host-a-main", "host-a-before");
        });
        await addEntry(a, "after");
        for (const device of [a, b, a]) {
            await sync(device);
        }
        expect(await entriesOf(a)).toEqual(["after", ...ALL_LATER]);
        expect(await entriesOf(b)).toEqual(["after", ...ALL_LATER]);
    });

    test("says that it is the older one when its Git branch was put back too and it wrote nothing since", async () => {
        let older = "";
        const { a, remote } = await devicesAfterLaterEntries(async (device, origin) => {
            older = (await device.git.call("-C", origin, "rev-parse", "refs/heads/host-a-main")).stdout.trim();
        });
        await whileStopped(a, async (directory) => {
            await a.git.call("-C", remote, "update-ref", "refs/heads/host-a-main", older);
            fs.rmSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
            fs.rmSync(path.join(directory, "generators-database"), { recursive: true });
        });
        await expect(sync(a)).rejects.toThrow(
            /only up to (\d+), but that writer's records up to (\d+) exist.*rename the branch host-a-main/
        );
    });
});

/**
 * Two devices in step at the entry "base". The first then writes one more entry, is put
 * back to the state before it, and writes another one instead.
 *
 * @param {(device: *, id: string) => Promise<void>} write
 * @param {number} minutesAhead - How far the clock of the second device is ahead.
 */
async function deviceWhichWroteTwice(write, minutesAhead) {
    const remote = await makeRemote();
    const a = await makeDevice("host-a", remote);
    const b = await makeDevice("host-b", remote);
    b.datetime.advanceByDuration(fromMinutes(minutesAhead));
    await write(b, "base");
    await sync(b);
    await sync(a);
    await a.interface.getEvent("base");
    await sync(a);
    await sync(b);
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
    await whileStopped(a, (directory) => fs.cpSync(directory, copy, { recursive: true }));
    await write(a, "first");
    await sync(a);
    await whileStopped(a, (directory) => {
        fs.rmSync(path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
        fs.cpSync(path.join(copy, LIVE_DATABASE_WORKING_PATH), path.join(directory, LIVE_DATABASE_WORKING_PATH), { recursive: true });
    });
    await write(a, "second");
    return { a, b, remote, copy };
}

// Both histories then have the same length and end with the same record.
describe.each([
    ["the last record only says how many nodes there are", addAndOpenEntry, 0],
    ["the clock is behind the other device's", addEntry, 24 * 60],
])("a device put back to an older state and used in the same way, when %s", (_label, write, minutesAhead) => {
    test("does not save it over its own Git branch", async () => {
        const { a, b, copy } = await deviceWhichWroteTwice(write, minutesAhead);
        try {
            await expect(sync(a)).rejects.toThrow(/older copy than the one this host already saved/);
            await sync(b);
            expect(await entriesOf(b)).toEqual(["base", "first"]);
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });

    test("and copied to another device, is reported by the devices which meet both", async () => {
        const { a, b, remote, copy } = await deviceWhichWroteTwice(write, minutesAhead);
        try {
            // What a third device under the same identity does.
            fs.rmSync(path.join(a.environment.workingDirectory(), "generators-database"), { recursive: true });
            await pushEmptyBranch(remote, "host-c-main");
            a.environment.hostname = () => "host-c";
            await expect(sync(a)).rejects.toThrow(/history forked/);
            await sync(b).catch(() => undefined);
            await expect(sync(b)).rejects.toThrow(/history forked/);
            expect(await entriesOf(a)).toEqual(["base", "second"]);
            expect(await entriesOf(b)).toHaveLength(2);
        } finally {
            fs.rmSync(copy, { recursive: true, force: true });
        }
    });
});
