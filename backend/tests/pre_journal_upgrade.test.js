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
const { getRootDatabase } = require("../src/generators/incremental_graph");
const {
    SHARED, addEntry, checkpointRepository, liveDatabase, makeRemote, preJournalDevice, publishLiveDatabase, publishOldCheckpoint,
    resetByOldRelease, shownOn, start, stop, sync,
} = require("./pre_journal_upgrade_helpers");

jest.setTimeout(120000);

/**
 * The commit of the device's branch on the remote.
 * @param {*} device
 * @param {string} remote
 * @returns {Promise<string>}
 */
async function branchOf(device, remote) {
    const { stdout } = await device.git.call("-C", remote, "rev-parse", device.environment.hostname() + "-main");
    return stdout.trim();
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

    test("a device put back to its old database, used and synchronized by the old release, and upgraded again, loses nothing on either device", async () => {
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
            // Started directly on the new release, the old copy would replace what the
            // device saved since. It is refused, however often it is tried.
            for (let attempt = 0; attempt < 2; attempt += 1) {
                await expect(start(phone)).rejects.toThrow(/older copy than the one this host already saved/);
            }
            // The old release starts on it, and its synchronization saves it.
            await publishOldCheckpoint(phone);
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

    test("an old database put back after an upgrade is refused, and moving it away continues from the saved one", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const old = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
        const everything = ["saved since", "text only on the phone", ...SHARED].sort();
        try {
            fs.cpSync(liveDatabase(phone), old, { recursive: true });
            await start(phone);
            await addEntry(phone, "saved since");
            await sync(phone);
            await stop(phone);

            for (const repository of ["present", "missing"]) {
                const saved = await branchOf(phone, remote);
                fs.rmSync(liveDatabase(phone), { recursive: true });
                fs.cpSync(old, liveDatabase(phone), { recursive: true });
                if (repository === "missing") {
                    fs.rmSync(checkpointRepository(phone), { recursive: true });
                }
                await expect(start(phone)).rejects.toThrow(/move the generators-leveldb directory away/);
                expect(await branchOf(phone, remote)).toBe(saved);

                fs.rmSync(liveDatabase(phone), { recursive: true });
                await start(phone);
                expect(await shownOn(phone)).toEqual(everything);
                await sync(phone);
                await stop(phone);
            }
        } finally {
            fs.rmSync(old, { recursive: true, force: true });
        }
    });

    /**
     * Change a stopped device's pre-Journal database.
     * @param {*} device
     * @param {(storage: *, identifierOf: (head: string) => *, database: *) => Promise<void>} change
     */
    async function changeOldDatabase(device, change) {
        const database = await getRootDatabase(device);
        const identifiers = [...database.getActiveIdentifierLookup().keyToId];
        await change(
            database.getSchemaStorage(),
            (head) => identifiers.find(([key]) => key.includes(`"${head}"`))[1],
            database
        );
        await database.close();
    }

    /** The old release adds an entry, as it does on a device whose clock shows `modifiedAt`. */
    const addOldEntry = (/** @type {string} */ id, /** @type {string} */ modifiedAt) =>
        async (/** @type {*} */ storage, /** @type {*} */ identifierOf) => {
            const list = identifierOf("all_events");
            const { events, ...rest } = await storage.values.get(list);
            const added = { ...events[0], id, input: "text " + id, original: "text " + id };
            await storage.values.put(list, { ...rest, events: [...events, added] });
            await storage.timestamps.put(list, { ...await storage.timestamps.get(list), modifiedAt });
        };

    test.each([
        ["an entry was added since", addOldEntry("added", "2026-12-31T00:00:00.000Z")],
        ["a node was made since", async (/** @type {*} */ storage) => {
            await storage.global.put("last_node_index", await storage.global.get("last_node_index") + 1);
        }],
    ])("an older copy of a database which was never upgraded is refused when %s", async (_label, change) => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const old = fs.mkdtempSync(path.join(os.tmpdir(), "old-database-"));
        try {
            fs.cpSync(liveDatabase(phone), old, { recursive: true });
            await changeOldDatabase(phone, change);
            await publishLiveDatabase(phone);
            const saved = await branchOf(phone, remote);
            fs.renameSync(liveDatabase(phone), liveDatabase(phone) + ".newer");
            fs.cpSync(old, liveDatabase(phone), { recursive: true });

            await expect(start(phone)).rejects.toThrow(/older copy than the one this host already saved.*previous release again/);
            expect(await branchOf(phone, remote)).toBe(saved);
            const { stdout } = await phone.git.call("ls-remote", "--heads", remote);
            expect(stdout).not.toContain("journal-canonical-bootstrap");

            // The saved one starts.
            fs.rmSync(liveDatabase(phone), { recursive: true });
            await start(phone);
            await stop(phone);
        } finally {
            fs.rmSync(old, { recursive: true, force: true });
        }
    });

    test.each([
        ["which used it further", addOldEntry("added", "2026-12-31T00:00:00.000Z")],
        // A synchronization of the old release deletes nodes with several inputs when their
        // inputs disagree, whatever their time is. The checkpoint before it still holds them.
        ["whose last synchronization deleted a node with inputs", async (/** @type {*} */ _storage, /** @type {*} */ identifierOf, /** @type {*} */ database) => {
            const identifier = identifierOf("last_entries");
            const replica = database.currentReplicaName();
            const kept = (await database.getSchemaStorage().global.get("identifiers_keys_map"))
                .filter((/** @type {[string, string]} */ [id]) => id !== identifier);
            await database.getSchemaStorage().global.put("identifiers_keys_map", kept);
            await database._rawDeleteKeys(["values", "timestamps", "freshness"].map((name) => `!${replica}!!${name}!${identifier}`));
            const { valid } = database.getSchemaStorage();
            for await (const input of valid.keys()) {
                const dependents = await valid.get(input);
                await valid.put(input, dependents.filter((/** @type {string} */ id) => id !== identifier));
            }
        }],
    ])("a device %s after its last checkpoint upgrades", async (_label, change) => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await changeOldDatabase(phone, change);
        await start(phone);
        expect(await shownOn(phone)).toEqual(expect.arrayContaining(["text only on the phone", ...SHARED]));
        await stop(phone);
    });

    test("a device whose last reset to an upgraded one did not reach its database upgrades, although its branch ends with the other's database", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const laptop = await preJournalDevice("laptop", remote);
        await start(laptop);
        await expect(sync(laptop)).rejects.toThrow(/phone/);
        await stop(laptop);
        await resetByOldRelease(phone, "laptop");
        await start(phone);
        expect(await shownOn(phone)).toContain("text only on the phone");
        await stop(phone);
    });

    test("a database is not taken for an older copy because its clock was ahead before", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await changeOldDatabase(phone, addOldEntry("ahead", "2027-06-01T00:00:00.000Z"));
        await publishLiveDatabase(phone);
        await changeOldDatabase(phone, addOldEntry("corrected", "2026-12-31T00:00:00.000Z"));

        await start(phone);
        expect(await shownOn(phone)).toEqual(expect.arrayContaining(["text ahead", "text corrected"]));
        await stop(phone);
    });

    test("a reset requested before startup opened the old database upgrades it first and keeps its identity", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const laptop = await preJournalDevice("laptop", remote);
        await start(laptop);
        await expect(sync(laptop)).rejects.toThrow(/phone/);

        phone.interface = makeInterface(() => phone);
        await phone.interface.synchronizeDatabase({ resetToHostname: "laptop" });
        expect(await shownOn(phone)).toEqual(await shownOn(laptop));

        await addEntry(phone, "added after the reset");
        await sync(phone);
        await sync(laptop);
        await sync(phone);
        expect(await shownOn(laptop)).toContain("added after the reset");
        expect(await shownOn(phone)).toEqual(await shownOn(laptop));
        await stop(phone);
        await stop(laptop);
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
