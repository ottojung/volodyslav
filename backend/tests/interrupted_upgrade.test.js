/**
 * An upgrade from the pre-Journal release which stopped halfway, or which starts from a
 * checkpoint of that release because the live database is gone.
 *
 * An upgrade installs the bootstrapped Journal first and migrates after it. Stopped in
 * between, it leaves a database the pre-Journal release still runs on, changing the graph
 * and not the Journal.
 */
const fs = require("fs");

const { getRootDatabase } = require("../src/generators/incremental_graph");
const {
    SHARED, addEntry, checkpointRepository, commitCheckpoint, liveDatabase, makeRemote, preJournalDevice, publishLiveDatabase,
    runRelease, shownOn, start, stop, sync, useOldReleaseOnUnfinishedUpgrade,
} = require("./pre_journal_upgrade_helpers");

jest.setTimeout(120000);

const PHONE = ["text only on the phone", ...SHARED].sort();
const LAPTOP = ["text only on the laptop", ...SHARED].sort();
const BOTH = ["text only on the laptop", ...PHONE].sort();

/**
 * Start the new release and have it stop before its migration began: Git finds the lock
 * another Git left behind.
 * @param {*} device
 */
async function interruptBeforeMigration(device) {
    const lock = checkpointRepository(device) + "/.git/index.lock";
    fs.writeFileSync(lock, "");
    const now = device.datetime.now().toMillis() / 1000;
    fs.utimesSync(lock, now, now);
    await expect(start(device)).rejects.toThrow();
    fs.rmSync(lock);
}

/**
 * Leave what remains when the migration stopped just before its end and the old release
 * then synchronized: that selects the replica the migration was writing to.
 * @param {*} device
 */
async function interruptAtMigrationEnd(device) {
    await start(device);
    await stop(device);
    // The commit made after the migration.
    await device.git.call("-C", checkpointRepository(device), "reset", "--quiet", "--hard", "HEAD~1");
}

/** @param {*} device */
async function removeSharedBootstrap(device) {
    await device.git.call(
        "-C", device.environment.generatorsRepository(), "update-ref", "-d", "refs/heads/journal-canonical-bootstrap"
    );
}

/**
 * @param {*} device - A stopped device.
 * @returns {Promise<{fingerprint: string, records: number}>}
 */
async function databaseOf(device) {
    const database = await getRootDatabase(device);
    let records = 0;
    for await (const key of database.getSchemaStorage().journal.keys()) {
        records += String(key).startsWith("record|") ? 1 : 0;
    }
    const fingerprint = database.getFingerprint();
    await database.close();
    return { fingerprint, records };
}

/**
 * @param {Promise<unknown>} operation
 * @returns {Promise<string>} What it failed with; empty when it did not fail.
 */
async function failureOf(operation) {
    return await operation.then(() => "", (error) => String(error.message));
}

/**
 * Start a device while the remote is away, use it, and synchronize it twice after the
 * remote is back.
 * @param {*} device
 * @param {string} remote
 * @returns {Promise<Array<string>>} What each synchronization failed with.
 */
async function startOfflineAndSyncTwice(device, remote) {
    fs.renameSync(remote, remote + ".away");
    await start(device);
    await addEntry(device, "on the copy");
    fs.renameSync(remote + ".away", remote);
    const failures = [await failureOf(sync(device)), await failureOf(sync(device))];
    await stop(device);
    return failures;
}

describe("an upgrade which stopped halfway, after which the old release was used", () => {
    test.each([
        ["before its migration began", BOTH, interruptBeforeMigration],
        ["at the end of its migration", BOTH, interruptAtMigrationEnd],
        ["before its migration began, and whose shared bootstrap was removed", LAPTOP, async (/** @type {*} */ device) => {
            await interruptBeforeMigration(device);
            await removeSharedBootstrap(device);
        }],
    ])("%s: the next upgrade keeps what the old release wrote", async (_label, everything, interrupt) => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await interrupt(phone);
        expect((await databaseOf(phone)).records).toBeGreaterThan(0);
        await useOldReleaseOnUnfinishedUpgrade(phone, "laptop");

        await start(phone);
        expect(await shownOn(phone)).toEqual(everything);
        await addEntry(phone, "after the upgrade");
        await sync(phone);

        const laptop = await preJournalDevice("laptop", remote);
        await start(laptop);
        await sync(laptop);
        expect(await shownOn(laptop)).toEqual(["after the upgrade", ...everything]);
        await stop(phone);
        await stop(laptop);
    });

    test("its checkpoint restores what the old release wrote", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await interruptBeforeMigration(phone);
        await useOldReleaseOnUnfinishedUpgrade(phone, "laptop");
        await publishLiveDatabase(phone);

        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(BOTH);
        await stop(phone);
    });

    test("it is not continued while the shared repository cannot tell", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await interruptBeforeMigration(phone);
        fs.renameSync(remote, remote + ".away");
        await expect(start(phone)).rejects.toThrow(/could not be asked/);
        fs.renameSync(remote + ".away", remote);
        await start(phone);
        expect(await shownOn(phone)).toEqual(PHONE);
        await stop(phone);
    });
});

describe("a power cut during an upgrade", () => {
    test("cannot leave a checkpoint of a database which is not on the disk", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        /** @type {string[]} */
        const steps = [];
        const { initialize } = phone.levelDatabase;
        phone.levelDatabase = { ...phone.levelDatabase, initialize: (/** @type {string} */ location) => {
            const level = initialize(location);
            const batch = level._batch.bind(level);
            level._batch = async (/** @type {*} */ operations, /** @type {*} */ options) => {
                await batch(operations, options);
                const isPointer = operations.some((/** @type {*} */ { key }) => String(key).includes("current_replica"));
                steps.push(options.sync === true ? "flush" : isPointer ? "pointer" : "write");
            };
            return level;
        } };
        const { git } = phone;
        phone.git = Object.create(git);
        phone.git.call = async (/** @type {string[]} */ ...args) => {
            if (args.includes("commit") && args.some((arg) => arg.includes("migration"))) {
                steps.push("checkpoint");
            }
            return await git.call(...args);
        };
        await start(phone);
        await stop(phone);

        expect(steps.filter((step) => step === "pointer")).toHaveLength(2);
        expect(steps.filter((step) => step === "checkpoint")).toHaveLength(2);
        steps.forEach((step, index) => {
            const before = steps.slice(0, index);
            const last = before.reverse().find((earlier) => earlier !== "write" || step === "checkpoint");
            expect(step === "pointer" || step === "checkpoint" ? last : "flush").toBe("flush");
        });
    });
});

describe("a database which finished its upgrade", () => {
    test("keeps its Journal through the next release's migration, whether or not it was used", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await start(phone);
        await stop(phone);
        const upgraded = await databaseOf(phone);

        runRelease(phone, "v0.1.0-9000-gunused");
        await start(phone);
        await stop(phone);
        expect((await databaseOf(phone)).fingerprint).toBe(upgraded.fingerprint);

        await removeSharedBootstrap(phone);
        runRelease(phone, "v0.1.0-9001-gunused");
        await start(phone);
        await addEntry(phone, "on the second release");
        await stop(phone);
        const used = await databaseOf(phone);
        expect(used.fingerprint).toBe(upgraded.fingerprint);
        expect(used.records).toBeGreaterThan(upgraded.records);

        // A database in use migrates without the network.
        runRelease(phone, "v0.1.0-9002-gused");
        fs.renameSync(remote, remote + ".away");
        await start(phone);
        expect(await shownOn(phone)).toEqual(["on the second release", ...PHONE]);
        await stop(phone);
        const again = await databaseOf(phone);
        expect(again.fingerprint).toBe(upgraded.fingerprint);
        expect(again.records).toBeGreaterThanOrEqual(used.records);
    });

    test("synchronizes after the old release was started on it and gave up", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await start(phone);
        await addEntry(phone, "on the new release");
        await stop(phone);
        // The old release commits the database before it finds that it cannot migrate it,
        // and lays out the Journal it does not know as it does every other JSON.
        await publishLiveDatabase(phone);
        const journal = checkpointRepository(phone) + "/rendered/r/journal/";
        for (const name of fs.readdirSync(journal)) {
            fs.writeFileSync(journal + name, JSON.stringify(JSON.parse(fs.readFileSync(journal + name, "utf8")), null, 2));
        }
        await commitCheckpoint(phone);

        await start(phone);
        await sync(phone);
        await addEntry(phone, "and later");
        await sync(phone);
        await stop(phone);
        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(["and later", "on the new release", ...PHONE]);
        await stop(phone);
    });

    // Without its repository, only the device's branch on the remote shows that the copy is
    // older. When the remote cannot be asked, the first synchronization finds out.
    test.each([
        ["with its repository", true, true],
        ["without its repository", false, true],
        ["without its repository and offline", false, false],
    ])("is refused by the next release when it is an older copy put back %s", async (_label, hasRepository, isOnline) => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await start(phone);
        await addEntry(phone, "before the copy");
        await stop(phone);
        fs.cpSync(liveDatabase(phone), liveDatabase(phone) + ".copy", { recursive: true });
        await start(phone);
        await addEntry(phone, "after the copy");
        await sync(phone);
        await stop(phone);
        const { stdout: saved } = await phone.git.call("-C", remote, "rev-parse", "phone-main");

        fs.rmSync(liveDatabase(phone), { recursive: true });
        fs.renameSync(liveDatabase(phone) + ".copy", liveDatabase(phone));
        if (!hasRepository) {
            fs.rmSync(checkpointRepository(phone), { recursive: true });
        }
        runRelease(phone, "v0.1.0-9001-gnext");
        const refusals = isOnline
            ? [await failureOf(start(phone))]
            : await startOfflineAndSyncTwice(phone, remote);
        for (const refusal of refusals) {
            expect(refusal).toMatch(/older copy than the one this host already saved/);
        }
        expect((await phone.git.call("-C", remote, "rev-parse", "phone-main")).stdout).toBe(saved);

        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(["after the copy", "before the copy", ...PHONE]);
        await addEntry(phone, "and later");
        await sync(phone);
        await sync(phone);
        await stop(phone);
    });

    test("migrates offline without its repository, and publishes on top of its branch later", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await start(phone);
        await addEntry(phone, "synchronized");
        await sync(phone);
        await addEntry(phone, "not synchronized");
        await stop(phone);
        fs.rmSync(checkpointRepository(phone), { recursive: true });
        const { stdout: saved } = await phone.git.call("-C", remote, "rev-parse", "phone-main");

        runRelease(phone, "v0.1.0-9001-gnext");
        fs.renameSync(remote, remote + ".away");
        await start(phone);
        fs.renameSync(remote + ".away", remote);
        await sync(phone);
        await phone.git.call("-C", remote, "merge-base", "--is-ancestor", saved.trim(), "phone-main");
        await stop(phone);
        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(["not synchronized", ...PHONE, "synchronized"].sort());
        await stop(phone);
    });

    test("and whose graph and Journal disagree is reported by the next release's migration", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await start(phone);
        await addEntry(phone, "in the Journal");
        await stop(phone);
        const before = await databaseOf(phone);

        const database = await getRootDatabase(phone);
        const storage = database.getSchemaStorage();
        const config = [...database.getActiveIdentifierLookup().keyToId]
            .find(([key]) => key.includes('"config"'));
        await storage.batch([storage.values.putOp(config[1], { type: "config", config: null })]);
        await database.close();

        runRelease(phone, "v0.1.0-9001-gnext");
        await expect(start(phone)).rejects.toThrow(/Journal/);
        expect(await databaseOf(phone)).toEqual(before);
    });
});

describe("a device whose database is gone and whose branch is still the old release's", () => {
    test("starts the new release from it, also after a restore which stopped halfway", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        fs.rmSync(liveDatabase(phone), { recursive: true });
        fs.rmSync(checkpointRepository(phone), { recursive: true });

        const moveDirectory = phone.mover.moveDirectory;
        phone.mover.moveDirectory = async () => { throw new Error("the power went out"); };
        await expect(start(phone)).rejects.toThrow(/the power went out/);
        expect(fs.existsSync(liveDatabase(phone))).toBe(false);
        phone.mover.moveDirectory = moveDirectory;

        await start(phone);
        expect(await shownOn(phone)).toEqual(PHONE);
        expect(await phone.interface.getConfig()).toMatchObject({ help: "h" });
        await addEntry(phone, "after the restore");
        await sync(phone);
        await stop(phone);

        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(["after the restore", ...PHONE]);
        await stop(phone);
    });
});
