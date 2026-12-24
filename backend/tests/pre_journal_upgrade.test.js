/**
 * The upgrade of databases which the last deployed pre-Journal release wrote.
 *
 * `mock-pre-journal-snapshots/{phone,laptop}` are the rendered databases of two devices
 * running v0.1.0-6412-gc072a0cc: they share three entries, one of which was deleted, and
 * a config, and each has one entry the other never saw. Their graph has no
 * `deleted_entries` node.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { scanFromFilesystem } = require("../src/generators/incremental_graph/database");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromMinutes } = require("../src/datetime/duration");
const { fromISOString } = require("../src/datetime");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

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
    fs.cpSync(
        path.join(__dirname, "mock-pre-journal-snapshots", hostname, "r"),
        path.join(repository, "rendered", "r"),
        { recursive: true }
    );
    const git = (/** @type {string[]} */ ...args) =>
        device.git.call("-C", repository, "-c", "user.name=v", "-c", "user.email=v", ...args);
    await git("add", "--all");
    await git("commit", "--quiet", "-m", "sync checkpoint");
    await git("push", "--quiet", "origin", branch);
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

describe("upgrading databases of the deployed pre-Journal release", () => {
    test("both devices keep everything they had, and each gets what only the other had", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const laptop = await preJournalDevice("laptop", remote);

        await start(phone);
        expect(await shownOn(phone)).toEqual(["text only on the phone", ...SHARED].sort());
        expect(await phone.interface.getConfig()).toMatchObject({ help: "h" });
        // The laptop has not upgraded yet, which the synchronization reports; the phone's
        // own branch is published before that.
        await expect(sync(phone)).rejects.toThrow(/laptop/);
        await addEntry(phone, "added on the upgraded phone");

        // The laptop upgrades later. It joins the artifact the phone published, so it
        // shows what the phone had when it upgraded as well as its own entry.
        await start(laptop);
        expect(await shownOn(laptop)).toEqual(
            ["text only on the laptop", "text only on the phone", ...SHARED].sort()
        );
        await addEntry(laptop, "added on the upgraded laptop");
        await sync(laptop);
        await sync(phone);
        await sync(laptop);

        const everything = [
            "added on the upgraded laptop",
            "added on the upgraded phone",
            "text only on the laptop",
            "text only on the phone",
            ...SHARED,
        ];
        expect(await shownOn(phone)).toEqual(everything);
        expect(await shownOn(laptop)).toEqual(everything);
        expect(await laptop.interface.getConfig()).toMatchObject({ help: "h" });
        await stop(phone);
        await stop(laptop);
    });

    test("a device put back to its old database after an upgrade, and upgraded again, loses nothing on either device", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const laptop = await preJournalDevice("laptop", remote);
        const old = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
        try {
            fs.cpSync(liveDatabase(phone), old, { recursive: true });
            await start(phone);
            await addEntry(phone, "before the rollback");
            await expect(sync(phone)).rejects.toThrow(/laptop/);
            await start(laptop);
            await sync(laptop);

            await stop(phone);
            fs.rmSync(liveDatabase(phone), { recursive: true });
            fs.cpSync(old, liveDatabase(phone), { recursive: true });
            await start(phone);
            for (const text of ["again 1", "again 2", "again 3"]) {
                await addEntry(phone, text);
            }
            await sync(phone);
            await sync(laptop);
            await sync(phone);

            const everything = [
                "again 1", "again 2", "again 3", "before the rollback",
                "text only on the laptop", "text only on the phone", ...SHARED,
            ];
            expect(await shownOn(laptop)).toEqual(everything);
            expect(await shownOn(phone)).toEqual(everything);
            await stop(phone);
            await stop(laptop);
        } finally {
            fs.rmSync(old, { recursive: true, force: true });
        }
    });

    test("a pre-Journal database which has an unreadable graph scheme is refused before anything is published", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const database = await getRootDatabase(phone);
        await database.getSchemaStorage().global.put("graph_scheme", "not a graph scheme");
        await database.close();
        await expect(start(phone)).rejects.toThrow(/graph scheme this release cannot read/);
        const { stdout } = await phone.git.call("ls-remote", "--heads", remote);
        expect(stdout).not.toContain("journal-canonical-bootstrap");
    });
});
