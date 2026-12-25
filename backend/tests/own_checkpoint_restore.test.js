/**
 * What a device whose live database is gone starts from: its own latest checkpoint,
 * which may be only in its local checkpoint repository.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

/** @returns {Promise<string>} A bare remote whose one branch belongs to no device. */
async function makeRemote() {
    const { git } = getMockedRootCapabilities();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "own-checkpoint-remote-"));
    const remote = path.join(root, "remote.git");
    const seed = path.join(root, "seed");
    await git.call("init", "--bare", "--quiet", "--", remote);
    await git.call("init", "--quiet", "--initial-branch", "main", "--", seed);
    await git.call("-C", seed, "-c", "user.name=v", "-c", "user.email=v", "commit", "--quiet", "--allow-empty", "-m", "seed");
    await git.call("-C", seed, "push", "--quiet", remote, "main");
    return remote;
}

/** @param {string} remote */
function makeDevice(remote) {
    const device = getMockedRootCapabilities();
    stubLogger(device);
    stubEnvironment(device);
    stubDatetime(device);
    device.environment.hostname = () => "phone";
    device.environment.generatorsRepository = () => remote;
    fs.mkdirSync(device.environment.workingDirectory(), { recursive: true });
    device.interface = makeInterface(() => device);
    return device;
}

/** @param {*} device @param {string} id */
async function addEntry(device, id) {
    await device.interface.ensureInitialized();
    device.datetime.advanceByDuration(fromMinutes(1));
    await transaction(device, async (storage) => {
        storage.addEntry({
            id: eventId.fromString(id),
            date: fromISOString("2024-01-01T00:00:00.000Z"),
            original: "text " + id,
            input: "text " + id,
            creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "phone" },
        }, []);
    });
}

/** @param {*} device */
async function sync(device) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await device.interface.synchronizeDatabase();
}

/** @param {*} device @returns {Promise<Array<string>>} */
async function entriesOf(device) {
    await device.interface.ensureInitialized();
    const events = await device.interface.getAllEvents();
    return events.map((/** @type {*} */ event) => eventId.toString(event.id)).sort();
}

/** @param {*} device @param {string} remote */
async function syncOffline(device, remote) {
    fs.renameSync(remote, remote + ".away");
    try {
        await expect(sync(device)).rejects.toThrow();
    } finally {
        fs.renameSync(remote + ".away", remote);
    }
}

/** @param {*} device */
const repositoryOf = (device) => path.join(device.environment.workingDirectory(), "generators-database");

/** @param {*} device Stop the device and lose its live database. */
async function loseDatabase(device) {
    await device.interface._database.close();
    device.interface = makeInterface(() => device);
    fs.rmSync(path.join(device.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH), { recursive: true });
}

describe("a device which lost its live database", () => {
    test("continues from a checkpoint it could not push, and synchronizes again", async () => {
        const remote = await makeRemote();
        const phone = makeDevice(remote);
        await addEntry(phone, "e1");
        await sync(phone);
        await addEntry(phone, "offline");
        await syncOffline(phone, remote);
        await loseDatabase(phone);

        expect(await entriesOf(phone)).toEqual(["e1", "offline"]);
        await addEntry(phone, "later");
        await sync(phone);

        fs.rmSync(repositoryOf(phone), { recursive: true });
        await loseDatabase(phone);
        expect(await entriesOf(phone)).toEqual(["e1", "later", "offline"]);
    });

    test("continues from its local checkpoint when the remote holds no branch of it, but not while the remote is unreachable", async () => {
        const remote = await makeRemote();
        const phone = makeDevice(remote);
        await addEntry(phone, "e1");
        await syncOffline(phone, remote);
        await sync(phone);
        await phone.git.call("-C", remote, "update-ref", "-d", "refs/heads/phone-main");
        await loseDatabase(phone);

        fs.renameSync(remote, remote + ".away");
        await expect(phone.interface.ensureInitialized()).rejects.toThrow(/recovery query was indeterminate/);
        fs.renameSync(remote + ".away", remote);
        expect(await entriesOf(phone)).toEqual(["e1"]);
    });

    test.each([
        ["is damaged", async (/** @type {string} */ repository, /** @type {*} */ git) => {
            const { stdout } = await git.call("-C", repository, "rev-parse", "HEAD:rendered/r/global");
            fs.rmSync(path.join(repository, ".git", "objects", stdout.trim().slice(0, 2)), { recursive: true });
        }],
        ["has diverged", async (/** @type {string} */ repository, /** @type {*} */ git) => {
            await git.call("-C", repository, "-c", "user.name=v", "-c", "user.email=v",
                "commit", "--quiet", "--amend", "--allow-empty", "-m", "something else");
        }],
    ])("continues from the remote branch when its local repository %s", async (_label, spoil) => {
        const remote = await makeRemote();
        const phone = makeDevice(remote);
        await addEntry(phone, "e1");
        await sync(phone);
        await loseDatabase(phone);
        await spoil(repositoryOf(phone), phone.git);
        expect(await entriesOf(phone)).toEqual(["e1"]);
    });

    test("continues from the remote branch when its local repository is older, and synchronizes again", async () => {
        const remote = await makeRemote();
        const phone = makeDevice(remote);
        await addEntry(phone, "e1");
        await sync(phone);
        const older = repositoryOf(phone) + ".copy";
        fs.cpSync(repositoryOf(phone), older, { recursive: true });
        await addEntry(phone, "e2");
        await sync(phone);

        for (const attempt of [1, 2]) {
            await loseDatabase(phone);
            fs.rmSync(repositoryOf(phone), { recursive: true });
            fs.cpSync(older, repositoryOf(phone), { recursive: true });
            // Something in it which was never pushed.
            await phone.git.call("-C", repositoryOf(phone), "-c", "user.name=v", "-c", "user.email=v",
                "commit", "--quiet", "--allow-empty", "-m", "only here " + attempt);

            // The power goes out after the repository was moved and before the database appears.
            const { moveDirectory } = phone.mover;
            phone.mover.moveDirectory = async (/** @type {string} */ from, /** @type {string} */ to) => {
                if (to.endsWith(LIVE_DATABASE_WORKING_PATH)) {
                    throw new Error("the power went out");
                }
                await moveDirectory(from, to);
            };
            await expect(phone.interface.ensureInitialized()).rejects.toThrow("the power went out");
            phone.mover.moveDirectory = moveDirectory;

            const added = ["e1", "e2", "later-1", "later-2"].slice(0, attempt + 1);
            expect(await entriesOf(phone)).toEqual(added);
            await addEntry(phone, "later-" + attempt);
            await sync(phone);
            const kept = await phone.git.call("-C", `${repositoryOf(phone)}-old-${attempt}`, "log", "-1", "--format=%s");
            expect(kept.stdout.trim()).toBe("only here " + attempt);
        }
    });
});

test.each([
    ["is empty", (/** @type {string} */ live) => {
        fs.rmSync(live, { recursive: true });
        fs.mkdirSync(live);
    }],
    ["lost the file which names its contents", (/** @type {string} */ live) => fs.rmSync(path.join(live, "CURRENT"))],
])("a device whose live directory %s restores its checkpoint and keeps the directory", async (_label, damage) => {
    const remote = await makeRemote();
    const phone = makeDevice(remote);
    await addEntry(phone, "saved");
    await sync(phone);
    await phone.interface._database.close();
    const live = path.join(phone.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
    damage(live);

    phone.interface = makeInterface(() => phone);
    expect(await entriesOf(phone)).toEqual(["saved"]);
    expect(fs.existsSync(live + "-old-1")).toBe(true);
    await sync(phone);
    expect(await entriesOf(phone)).toEqual(["saved"]);
    await phone.interface._database.close();
});
