/**
 * What the user saved is on disk before the save is acknowledged, and before an
 * original it was copied from is deleted. Commits of computed values are not synced
 * one by one.
 */

const fs = require("fs");
const path = require("path");
const eventId = require("../src/event/id");
const { asset } = require("../src/event");
const { fromISOString } = require("../src/datetime");
const { transaction } = require("../src/event_log_storage");
const { makeFromBuffer } = require("../src/filesystem/file_ref");
const { processDiaryAudios } = require("../src/diary");
const { isFileWriterError } = require("../src/filesystem").writer;
const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubEnvironment, stubDatetime, ensureLiveDatabaseDirectory } = require("./stubs");

async function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    ensureLiveDatabaseDirectory(capabilities);
    fs.mkdirSync(capabilities.environment.eventLogAssetsDirectory(), { recursive: true });
    await capabilities.interface.ensureInitialized();
    return capabilities;
}

/** @param {string} id */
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
 * Call `onWrite` with whether LevelDB is asked to sync, for each batch it is given.
 * @param {*} capabilities
 * @param {(isSynced: boolean) => void} onWrite
 */
function watchDatabaseWrites(capabilities, onWrite) {
    const { db } = capabilities.interface._database;
    const original = db._batch.bind(db);
    db._batch = async (/** @type {*} */ operations, /** @type {*} */ options) => {
        await original(operations, options);
        onWrite(options.sync === true);
    };
}

describe("graph commits", () => {
    test("the user's writes are synced and computed values are not", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.mergeEntries([makeEvent("0")]);
        await iface.changeDeletedEntryIds(["0"], []);
        await iface.setConfig({ help: "0", shortcuts: [] });
        await iface.setOntology({ types: [], modifiers: [] });

        /** @type {boolean[]} */
        let writes = [];
        watchDatabaseWrites(capabilities, (isSynced) => writes.push(isSynced));
        const lastWriteOf = async (/** @type {() => Promise<unknown>} */ procedure) => {
            writes = [];
            await procedure();
            return writes[writes.length - 1];
        };

        await expect(lastWriteOf(() => iface.mergeEntries([makeEvent("1")]))).resolves.toBe(true);
        await expect(lastWriteOf(() => iface.changeDeletedEntryIds(["1"], []))).resolves.toBe(true);
        await expect(lastWriteOf(() => iface.changeDeletedEntryIds([], ["1"]))).resolves.toBe(true);
        await expect(lastWriteOf(() => iface.setConfig({ help: "1", shortcuts: [] }))).resolves.toBe(true);
        await expect(lastWriteOf(() => iface.setOntology({ types: [{ name: "t", description: "d" }], modifiers: [] })))
            .resolves.toBe(true);

        writes = [];
        await iface.getEventsCount();
        await iface.pullGraphNode("meta_events");
        await iface.getEvent("1");
        expect(writes.length).toBeGreaterThan(0);
        expect(writes).not.toContain(true);
    });

    test("the flush which ends a bulk write reaches the disk and changes no key", async () => {
        const capabilities = await getTestCapabilities();
        const database = capabilities.interface._database;
        const keysBefore = await database.db.keys().all();
        /** @type {boolean[]} */
        const writes = [];
        watchDatabaseWrites(capabilities, (isSynced) => writes.push(isSynced));

        await database._rawSync();

        expect(writes).toEqual([true]);
        await expect(database.db.keys().all()).resolves.toEqual(keysBefore);
    });
});

describe("files", () => {
    test("a recording's copy and its entry are on disk before the original is deleted", async () => {
        const capabilities = await getTestCapabilities();
        const recordings = capabilities.environment.diaryAudiosDirectory();
        const original = path.join(recordings, "20250511T000000Z.good.mp3");
        fs.mkdirSync(recordings, { recursive: true });
        fs.writeFileSync(original, "audio");
        capabilities.checker.isFileStable = async () => true;

        /** @type {string[]} */
        const steps = [];
        const root = capabilities.environment.eventLogAssetsDirectory();
        const { syncFile, syncDirectory } = capabilities.writer;
        capabilities.writer.syncFile = async (/** @type {*} */ file) => {
            expect(fs.readFileSync(file.path, "utf8")).toBe("audio");
            await syncFile(file);
            steps.push("file");
        };
        const { moveFile } = capabilities.mover;
        capabilities.mover.moveFile = async (/** @type {*} */ file, /** @type {string} */ destination) => {
            await moveFile(file, destination);
            steps.push("move to " + path.basename(destination));
        };
        capabilities.writer.syncDirectory = async (/** @type {string} */ directory) => {
            await syncDirectory(directory);
            steps.push("directory depth " + path.relative(root, directory).split(path.sep).filter(Boolean).length);
        };
        watchDatabaseWrites(capabilities, (isSynced) => { if (isSynced) steps.push("entry"); });
        const deleteFile = capabilities.deleter.deleteFile;
        capabilities.deleter.deleteFile = async (/** @type {string} */ file) => {
            steps.push("delete " + path.basename(file));
            await deleteFile(file);
        };

        await processDiaryAudios(capabilities);

        expect(steps).toEqual([
            "file",
            "move to 20250511T000000Z.good.mp3",
            "directory depth 3",
            "directory depth 2",
            "directory depth 1",
            "directory depth 0",
            "entry",
            "delete 20250511T000000Z.good.mp3",
        ]);
        expect(fs.existsSync(original)).toBe(false);
    });

    test("an attachment which cannot be synced fails the save, and leaves no entry", async () => {
        const capabilities = await getTestCapabilities();
        const event = makeEvent("1");
        const attachment = asset.make(event, makeFromBuffer("note.txt", Buffer.from("payload")));
        capabilities.writer.syncFile = async () => { throw new Error("disk is failing"); };

        await expect(transaction(capabilities, async (storage) => { storage.addEntry(event, [attachment]); }))
            .rejects.toThrow("disk is failing");

        await expect(capabilities.interface.getAllEvents()).resolves.toEqual([]);
        expect(fs.existsSync(asset.targetPath(capabilities, attachment))).toBe(false);
    });

    test("syncing something which does not exist is an error", async () => {
        const capabilities = await getTestCapabilities();
        const missing = path.join(capabilities.environment.eventLogAssetsDirectory(), "missing");
        const failure = await capabilities.writer.syncDirectory(missing).then(() => undefined, (/** @type {unknown} */ error) => error);
        expect(isFileWriterError(failure)).toBe(true);
    });
});
