/**
 * An upgrade from the pre-Journal release which stops while its migration copies the
 * Journal, after which the pre-Journal release synchronizes.
 *
 * That synchronization writes the graph into the replica the migration was writing to and
 * selects it, with whatever part of the Journal the copy had reached. The next upgrade
 * must recognize the leftover at every such point.
 */
const fs = require("fs");

jest.mock("../src/generators/incremental_graph/database/constants", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database/constants"),
    RAW_BATCH_CHUNK_SIZE: 8,
}));

const { getRootDatabase } = require("../src/generators/incremental_graph");
const {
    SHARED, liveDatabase, makeRemote, preJournalDevice, publishLiveDatabase, shownOn, start, stop,
    useOldReleaseOnUnfinishedUpgrade: changeWithOldRelease,
} = require("./pre_journal_upgrade_helpers");

jest.setTimeout(300000);

const EVERYTHING = ["text only on the laptop", "text only on the phone", ...SHARED].sort();
const JOURNAL = "!journal!";
const TEXT = { valueEncoding: "utf8" };

/**
 * Let a device's database fail from the `stopAt`-th batch on which copies the Journal
 * after the bootstrap was selected.
 * @param {*} device
 */
function stoppableCopy(device) {
    const control = { batches: 0, stopAt: Infinity, bootstrapped: "" };
    const { initialize } = device.levelDatabase;
    device.levelDatabase = { ...device.levelDatabase, initialize: (/** @type {string} */ location) => {
        const level = initialize(location);
        const batch = level._batch.bind(level);
        level._batch = async (/** @type {*} */ operations, /** @type {*} */ options) => {
            const pointer = operations.find((/** @type {*} */ { key }) => String(key).endsWith("!current_replica"));
            if (pointer !== undefined && control.bootstrapped === "") {
                control.bootstrapped = String(pointer.value).includes("x") ? "x" : "y";
            }
            const target = control.bootstrapped === "x" ? "y" : "x";
            if (control.bootstrapped !== "" && operations.some(
                (/** @type {*} */ { type, key }) => type === "put" && String(key).startsWith(`!${target}!${JOURNAL}`)
            )) {
                control.batches += 1;
            }
            if (control.batches >= control.stopAt) {
                throw new Error("the process is gone");
            }
            return await batch(operations, options);
        };
        return level;
    } };
    return control;
}

/**
 * What a synchronization of the pre-Journal release does to its database: everything but
 * the Journal goes into the other replica, which is then selected.
 * @param {*} device
 * @returns {Promise<Array<string>>} The Journal keys the selected replica holds.
 */
async function selectOtherReplicaAsOldRelease(device) {
    const database = await getRootDatabase(device);
    const from = database.db.sublevel(database.currentReplicaName(), TEXT);
    const to = database.db.sublevel(database.otherReplicaName(), TEXT);
    const operations = [];
    const journal = [];
    for await (const key of to.keys()) {
        if (String(key).startsWith(JOURNAL)) journal.push(String(key).slice(JOURNAL.length));
        else operations.push({ type: "del", key, sublevel: to });
    }
    for await (const [key, value] of from.iterator()) {
        if (!String(key).startsWith(JOURNAL)) operations.push({ type: "put", key, value, sublevel: to });
    }
    await database.db.batch(operations);
    await database.db.sublevel("_meta", { valueEncoding: "json" }).put("current_replica", database.otherReplicaName());
    await database.close();
    return journal;
}

/**
 * Let the pre-Journal release change the database and, when `isPublished`, publish its
 * checkpoint, which then has to restore the device without its live database.
 * @param {*} device
 * @param {boolean} isPublished
 */
async function workOnOldRelease(device, isPublished) {
    await changeWithOldRelease(device, "laptop");
    if (isPublished) {
        await publishLiveDatabase(device);
        fs.rmSync(liveDatabase(device), { recursive: true });
    }
}

test("wherever the copy stopped, the next upgrade keeps what the old release wrote", async () => {
    const remote = await makeRemote();
    const phone = await preJournalDevice("phone", remote);
    const control = stoppableCopy(phone);
    const directories = [phone.environment.workingDirectory(), remote];
    for (const directory of directories) fs.cpSync(directory, directory + ".saved", { recursive: true });

    /** @type {Array<string>} */
    const left = [];
    for (let stopAt = 1; ; stopAt += 1) {
        for (const directory of directories) {
            fs.rmSync(directory, { recursive: true });
            fs.cpSync(directory + ".saved", directory, { recursive: true });
        }
        Object.assign(control, { batches: 0, stopAt, bootstrapped: "" });
        const stopped = await start(phone).then(() => false, () => true);
        Object.assign(control, { batches: 0, stopAt: Infinity });
        if (!stopped) {
            await stop(phone);
            break;
        }
        const journal = await selectOtherReplicaAsOldRelease(phone);
        left.push([...new Set(journal.map((key) => key.split("|")[0]))].join("+"));
        await workOnOldRelease(phone, stopAt % 2 === 0);
        await start(phone);
        expect(await shownOn(phone)).toEqual(EVERYTHING);
        await stop(phone);
    }
    // The copy stops with nothing, with records only, and with records and other keys.
    expect(left[0]).toBe("");
    expect(left).toContain("record");
    expect(left.some((families) => families.includes("record") && families.includes("occurrence"))).toBe(true);
    expect(left).not.toContain("occurrence");
});
