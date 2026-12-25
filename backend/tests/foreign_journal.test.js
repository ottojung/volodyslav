/**
 * A device which still ran the pre-Journal release and was reset there to a device which
 * already ran a Journal release: it then holds the other's Journal.
 */
const fs = require("fs");
const path = require("path");

const { getRootDatabase } = require("../src/generators/incremental_graph");
const { scanFromFilesystem } = require("../src/generators/incremental_graph/database");
const {
    SHARED, addEntry, checkpointRepository, liveDatabase, makeRemote, preJournalDevice, publishLiveDatabase, resetByOldRelease,
    shownOn, start, stop, sync,
} = require("./pre_journal_upgrade_helpers");

jest.setTimeout(120000);

/**
 * The laptop upgraded, and the phone was reset to it by the old release.
 * @returns {Promise<{remote: string, phone: *, laptop: *}>}
 */
async function phoneResetToUpgradedLaptop() {
    const remote = await makeRemote();
    const phone = await preJournalDevice("phone", remote);
    const laptop = await preJournalDevice("laptop", remote);
    await start(laptop);
    await addEntry(laptop, "on the upgraded laptop");
    await expect(sync(laptop)).rejects.toThrow(/phone/);
    await resetByOldRelease(phone, "laptop");
    // The old release brings the laptop's database into the phone's, and keeps only the
    // phone's fingerprint.
    const database = await getRootDatabase(phone);
    const fingerprint = database.getFingerprint();
    const replica = database.currentReplicaName();
    await scanFromFilesystem(phone, database, path.join(checkpointRepository(phone), "rendered", "r"), replica);
    await database.schemaStorageForReplica(replica).global.put("fingerprint", fingerprint);
    await database.close();
    return { remote, phone, laptop };
}

/** @param {*} device @param {string} remote @param {string} revision */
async function fingerprintAt(device, remote, revision) {
    return (await device.git.call("-C", remote, "show", revision + ":rendered/r/global/fingerprint")).stdout;
}

describe("a device reset by the old release to an upgraded one", () => {
    test("is refused at startup, every time, with what to do", async () => {
        const { phone, laptop } = await phoneResetToUpgradedLaptop();
        for (let attempt = 0; attempt < 2; attempt += 1) {
            await expect(start(phone)).rejects.toThrow(/holds the Journal of another device.*move the generators-leveldb directory away/);
        }
        await stop(laptop);
    });

    test.each([
        ["its branch ends with the mixed database", async (/** @type {*} */ phone) => {
            await publishLiveDatabase(phone);
        }],
        ["only its local repository holds the mixed database", async (/** @type {*} */ phone, /** @type {string} */ remote) => {
            const before = (await phone.git.call("-C", remote, "rev-parse", "phone-main")).stdout.trim();
            await publishLiveDatabase(phone);
            await phone.git.call("-C", remote, "update-ref", "refs/heads/phone-main", before);
        }],
        ["its branch ends with the other device's database", async (/** @type {*} */ phone) => {
            fs.rmSync(checkpointRepository(phone), { recursive: true });
        }],
    ])("starts as a new device once its database is moved away, when %s", async (_label, leave) => {
        const { remote, phone, laptop } = await phoneResetToUpgradedLaptop();
        await leave(phone, remote);
        fs.renameSync(liveDatabase(phone), liveDatabase(phone) + ".moved");
        const before = (await phone.git.call("-C", remote, "rev-parse", "phone-main")).stdout.trim();

        await start(phone);
        expect(await shownOn(phone)).toEqual([]);
        await addEntry(phone, "on the new phone");
        await sync(phone);
        await sync(laptop);
        await addEntry(laptop, "and later");
        await sync(laptop);
        await sync(phone);
        const everything = ["and later", "on the new phone", "on the upgraded laptop", "text only on the laptop", ...SHARED];
        expect(await shownOn(phone)).toEqual(everything);
        expect(await shownOn(laptop)).toEqual(everything);

        // The two write under different identities, and the phone's branch only grew: what
        // it had before the reset is in its history.
        const own = await fingerprintAt(phone, remote, "phone-main");
        expect(own).not.toBe(await fingerprintAt(phone, remote, "laptop-main"));
        await phone.git.call("-C", remote, "merge-base", "--is-ancestor", before, "phone-main");
        const { stdout } = await phone.git.call("-C", remote, "log", "--format=%H", "-Stext only on the phone", "phone-main");
        expect(stdout.trim()).not.toBe("");

        await stop(phone);
        fs.rmSync(liveDatabase(phone), { recursive: true });
        await start(phone);
        expect(await shownOn(phone)).toEqual(everything);
        await stop(phone);
        await stop(laptop);
    });
});
