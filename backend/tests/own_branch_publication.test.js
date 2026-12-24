/**
 * What a device's own branch on the generators remote holds, seen from whole devices
 * synchronizing over a real Git remote.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { makeInterface } = require("../src/generators/interface");
const { LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(240000);

/**
 * A bare remote with one branch which belongs to no device.
 * @returns {Promise<string>}
 */
async function makeRemote() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "own-branch-remote-"));
    const remote = path.join(root, "remote.git");
    const git = getMockedRootCapabilities().git;
    await git.call("init", "--bare", "--quiet", "--", remote);
    await pushCommit(remote, "main", {});
    return remote;
}

/**
 * Push a root commit holding `files` as `branch`.
 * @param {string} remote
 * @param {string} branch
 * @param {Record<string, string>} files
 * @returns {Promise<string>} The commit.
 */
async function pushCommit(remote, branch, files) {
    const { git } = getMockedRootCapabilities();
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "own-branch-seed-"));
    const inTree = async (/** @type {string[]} */ ...args) =>
        (await git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args)).stdout.trim();
    try {
        await git.call("init", "--quiet", "--initial-branch", branch, "--", workTree);
        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(workTree, name)), { recursive: true });
            fs.writeFileSync(path.join(workTree, name), content);
        }
        await inTree("add", "--all");
        await inTree("commit", "--quiet", "--allow-empty", "-m", "seed " + branch);
        await inTree("push", "--quiet", remote, branch);
        return await inTree("rev-parse", "HEAD");
    } finally {
        fs.rmSync(workTree, { recursive: true, force: true });
    }
}

/**
 * A device which was never started: it has no local state at all.
 * @param {string} hostname
 * @param {string} remote
 */
function makeDevice(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    fs.mkdirSync(capabilities.environment.workingDirectory(), { recursive: true });
    capabilities.interface = makeInterface(() => capabilities);
    return capabilities;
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
async function stop(device) {
    await device.interface._database.close();
    device.interface = makeInterface(() => device);
}

/** @param {*} device @param {string} directory */
function loseDirectory(device, directory) {
    fs.rmSync(path.join(device.environment.workingDirectory(), directory), { recursive: true });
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
            creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
        }, []);
    });
}

/** @param {*} device @param {{ resetToHostname?: string }} [options] */
async function sync(device, options) {
    await device.interface.ensureInitialized();
    device.datetime.advanceByDuration(fromMinutes(1));
    await device.interface.synchronizeDatabase(options);
}

/** @param {*} device @returns {Promise<Array<string>>} */
async function entriesOf(device) {
    const events = await device.interface.getAllEvents();
    return events.map((/** @type {*} */ event) => eventId.toString(event.id)).sort();
}

/** @param {string} remote @param {string[]} args @returns {Promise<string>} */
async function onRemote(remote, ...args) {
    const { git } = getMockedRootCapabilities();
    return (await git.call("-C", remote, "-c", "safe.directory=*", ...args)).stdout.trim();
}

/** @param {string} remote @param {string} hostname */
async function branchFingerprint(remote, hostname) {
    return JSON.parse(await onRemote(remote, "show", `${hostname}-main:rendered/r/global/fingerprint`));
}

/** @param {string} remote @returns {Promise<string>} Every branch and its commit. */
async function heads(remote) {
    return await onRemote(remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads");
}

/**
 * The entries a device put on the remote shows after losing everything it had locally.
 * @param {string} remote
 * @param {string} hostname
 */
async function entriesRestoredFrom(remote, hostname) {
    const restored = makeDevice(hostname, remote);
    await restored.interface.ensureInitialized();
    const entries = await entriesOf(restored);
    await stop(restored);
    return entries;
}

/**
 * Two devices which know each other's first entry.
 */
async function makePair() {
    const remote = await makeRemote();
    const a = makeDevice("host-a", remote);
    const b = makeDevice("host-b", remote);
    await addEntry(a, "a1");
    await sync(a);
    await addEntry(b, "b1");
    await sync(b);
    await sync(a);
    return { remote, a, b };
}

/**
 * Make the `count`-th and every later push of a device fail.
 * @param {*} device
 * @param {number} count
 * @returns {() => void} Lets pushes through again.
 */
function failPushesFrom(device, count) {
    const git = device.git;
    let pushes = 0;
    device.git = Object.create(git);
    device.git.call = async (/** @type {string[]} */ ...args) => {
        if (args.includes("push")) {
            pushes += 1;
            if (pushes >= count) {
                throw new Error("the remote hung up");
            }
        }
        return await git.call(...args);
    };
    return () => { device.git = git; };
}

describe("a device whose branch the remote does not hold yet", () => {
    test("synchronizes, gets everyone's entries and gives its own", async () => {
        const remote = await makeRemote();
        const a = makeDevice("host-a", remote);
        await addEntry(a, "a1");
        await sync(a);
        expect(await onRemote(remote, "branch", "--list", "host-a-main")).toContain("host-a-main");

        const b = makeDevice("host-b", remote);
        await addEntry(b, "b1");
        await sync(b);
        expect(await entriesOf(b)).toEqual(["a1", "b1"]);
        await sync(a);
        expect(await entriesOf(a)).toEqual(["a1", "b1"]);
    });

    test("reports an unreachable remote, creates nothing for it, and synchronizes once it is back", async () => {
        const remote = await makeRemote();
        const a = makeDevice("host-a", remote);
        await addEntry(a, "a1");
        fs.renameSync(remote, remote + ".away");
        await expect(sync(a)).rejects.toThrow("Failed to synchronize repository");
        expect(fs.existsSync(path.join(a.environment.workingDirectory(), "generators-database"))).toBe(false);

        fs.renameSync(remote + ".away", remote);
        await sync(a);
        expect(await entriesRestoredFrom(remote, "host-a")).toEqual(["a1"]);
    });

    test("only adds to a branch which appeared on the remote in the meantime", async () => {
        const remote = await makeRemote();
        const a = makeDevice("host-a", remote);
        await addEntry(a, "a1");
        const appeared = await pushCommit(remote, "host-a-main", { "note.txt": "someone else's" });
        await sync(a);
        await onRemote(remote, "merge-base", "--is-ancestor", appeared, "host-a-main");
        expect(await entriesRestoredFrom(remote, "host-a")).toEqual(["a1"]);
    });
});

describe("a synchronization which received something", () => {
    test("publishes it, so a reset to that device keeps it", async () => {
        const { remote, a, b } = await makePair();
        await addEntry(a, "a2");
        await sync(a);
        await sync(b);
        expect(await entriesOf(b)).toEqual(["a1", "a2", "b1"]);
        expect(await entriesRestoredFrom(remote, "host-b")).toEqual(["a1", "a2", "b1"]);

        await sync(a, { resetToHostname: "host-b" });
        expect(await entriesOf(a)).toEqual(["a1", "a2", "b1"]);
    });

    test("settles: once every device has everything, synchronizing makes no commits", async () => {
        const { remote, a, b } = await makePair();
        const c = makeDevice("host-c", remote);
        await addEntry(c, "c1");
        await addEntry(a, "a2");
        await addEntry(b, "b2");
        for (let round = 0; round < 2; round += 1) {
            for (const device of [a, b, c]) {
                await sync(device);
            }
        }
        const settled = await heads(remote);
        for (let round = 0; round < 2; round += 1) {
            for (const device of [c, a, b]) {
                await sync(device);
            }
        }
        expect(await heads(remote)).toBe(settled);
        for (const device of [a, b, c]) {
            expect(await entriesOf(device)).toEqual(["a1", "a2", "b1", "b2", "c1"]);
        }
    });

    test("reports that publishing it failed, and publishes it next time", async () => {
        const { remote, a, b } = await makePair();
        await addEntry(a, "a2");
        await sync(a);
        const restore = failPushesFrom(b, 2);
        await expect(sync(b)).rejects.toThrow("the remote hung up");
        restore();
        expect(await entriesOf(b)).toEqual(["a1", "a2", "b1"]);
        expect(await entriesRestoredFrom(remote, "host-b")).toEqual(["a1", "b1"]);

        await sync(b);
        expect(await entriesRestoredFrom(remote, "host-b")).toEqual(["a1", "a2", "b1"]);
    });

    test("publishes the hosts which merged, and reports the one which did not", async () => {
        const { remote, a, b } = await makePair();
        await pushCommit(remote, "broken-main", { "rendered/r/journal/state": "not json" });
        await addEntry(a, "a2");
        await sync(a).catch(() => undefined);

        const error = await sync(b).catch((e) => e);
        expect(isSyncMergeAggregateError(error)).toBe(true);
        expect(error.failures.map((/** @type {*} */ f) => f.hostname)).toEqual(["broken"]);
        expect(await entriesRestoredFrom(remote, "host-b")).toEqual(["a1", "a2", "b1"]);

        // With the push failing as well, both failures are in the report.
        await addEntry(a, "a3");
        await sync(a).catch(() => undefined);
        failPushesFrom(b, 2);
        const both = await sync(b).catch((e) => e);
        expect(isSyncMergeAggregateError(both)).toBe(true);
        expect(both.failures.map((/** @type {*} */ f) => f.hostname)).toEqual(["broken", "host-b"]);
        expect(both.message).toContain("the remote hung up");
    });
});

describe("a reset to another host", () => {
    test("publishes the device's own database and identity, with its unsynced entries in the history", async () => {
        const { remote, a, b } = await makePair();
        const own = await branchFingerprint(remote, "host-a");
        const other = await branchFingerprint(remote, "host-b");
        await addEntry(a, "a-unsynced");
        await addEntry(b, "b2");
        await sync(b);

        await sync(a, { resetToHostname: "host-b" });
        const after = await entriesOf(a);
        expect(after).toEqual(["a1", "b1", "b2"]);
        // The first commit of a branch the device began itself holds no files.
        const log = (await onRemote(remote, "rev-list", "--min-parents=1", "host-a-main")).split("\n");
        for (const commit of log) {
            const fingerprint = await onRemote(remote, "show", `${commit}:rendered/r/global/fingerprint`);
            expect(JSON.parse(fingerprint)).toBe(own);
        }
        // The commit before the reset shows the entry the reset took out of the list.
        const before = await onRemote(remote, "rev-parse", "host-a-main~1");
        await onRemote(remote, "branch", "saved-main", before);
        expect(await entriesRestoredFrom(remote, "saved")).toEqual(["a-unsynced", "a1", "b1"]);
        await onRemote(remote, "branch", "-D", "saved-main");

        // Losing the device's local state gives it back its own identity and list, and
        // both devices go on synchronizing.
        await stop(a);
        loseDirectory(a, LIVE_DATABASE_WORKING_PATH);
        loseDirectory(a, "generators-database");
        await a.interface.ensureInitialized();
        expect(a.interface._database.getFingerprint()).toBe(own);
        expect(await branchFingerprint(remote, "host-b")).toBe(other);
        expect(await entriesOf(a)).toEqual(after);
        await addEntry(a, "a-after");
        await addEntry(b, "b-after");
        for (const device of [a, b, a]) {
            await sync(device);
        }
        for (const device of [a, b]) {
            expect(await entriesOf(device)).toEqual(["a-after", "a1", "b-after", "b1", "b2"]);
        }
    });

    test("which is refused leaves the device's own database, and its branch holding it", async () => {
        const { remote, a, b } = await makePair();
        const own = await branchFingerprint(remote, "host-a");
        await stop(b);
        runRelease(b, "9.9.9-other");
        await addEntry(b, "b2");
        await sync(b).catch(() => undefined);
        await addEntry(a, "a-unsynced");

        await expect(sync(a, { resetToHostname: "host-b" })).rejects.toThrow(/version/i);
        expect(await entriesOf(a)).toEqual(["a-unsynced", "a1", "b1"]);
        expect(await branchFingerprint(remote, "host-a")).toBe(own);
        expect(await entriesRestoredFrom(remote, "host-a")).toEqual(["a-unsynced", "a1", "b1"]);

        // A host the remote does not know is refused before anything is pushed.
        await addEntry(a, "a-unsynced-2");
        const before = await heads(remote);
        await expect(sync(a, { resetToHostname: "nobody" })).rejects.toThrow("nobody");
        expect(await heads(remote)).toBe(before);
        expect(await entriesOf(a)).toEqual(["a-unsynced", "a-unsynced-2", "a1", "b1"]);
    });
});

describe("a migration which finds no checkpoint repository", () => {
    test.each([
        ["the device lost everything and is restored by a newer release", [LIVE_DATABASE_WORKING_PATH, "generators-database"]],
        ["only the checkpoint repository was lost before an upgrade", ["generators-database"]],
    ])("%s: the first synchronization publishes on top of the device's branch", async (_label, lost) => {
        const { remote, a, b } = await makePair();
        const published = await onRemote(remote, "rev-parse", "host-a-main");
        await stop(a);
        await stop(b);
        for (const directory of lost) {
            loseDirectory(a, directory);
        }
        runRelease(a, "9.9.9-next");
        runRelease(b, "9.9.9-next");
        await addEntry(a, "a2");
        for (let round = 1; round <= 3; round += 1) {
            await addEntry(a, "a-round-" + round);
            // The peer may still hold the previous release's snapshot in round one.
            await sync(a).catch((error) => {
                if (round > 1 || !isSyncMergeAggregateError(error)) {
                    throw error;
                }
            });
            expect(await entriesRestoredFromRelease(remote, "host-a", "9.9.9-next")).toContain("a-round-" + round);
            await onRemote(remote, "merge-base", "--is-ancestor", published, "host-a-main");
            await sync(b);
        }
        expect(await entriesOf(b)).toEqual(["a-round-1", "a-round-2", "a-round-3", "a1", "a2", "b1"]);
    });
});

/** @param {string} remote @param {string} hostname @param {string} version */
async function entriesRestoredFromRelease(remote, hostname, version) {
    const restored = makeDevice(hostname, remote);
    runRelease(restored, version);
    await restored.interface.ensureInitialized();
    const entries = await entriesOf(restored);
    await stop(restored);
    return entries;
}
