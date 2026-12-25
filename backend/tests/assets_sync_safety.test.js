/**
 * An attached file is never lost or damaged by an assets synchronization: neither one
 * which is being saved meanwhile, nor one whose copy on the other side is damaged.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { synchronize, isAssetsSynchronizationError } = require("../src/assets");
const eventId = require("../src/event/id");
const { asset } = require("../src/event");
const { fromISOString } = require("../src/datetime");
const { transaction, deleteUnfinishedAssets } = require("../src/event_log_storage");
const { makeFromBuffer } = require("../src/filesystem/file_ref");
const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubEnvironment, stubDatetime, ensureLiveDatabaseDirectory } = require("./stubs");

/**
 * A stand-in for `rsync --recursive --times`, which need not be installed where the
 * tests run. As rsync does, it copies a file which is missing at the destination, or
 * has another size or whole-second modification time there; it skips a source file it
 * cannot read, and fails at the end because of it.
 * @param {Set<string>} unreadable
 * @param {string[]} args
 */
function rsyncStandIn(unreadable, args) {
    const [from, to] = args.slice(-2);
    const excluded = args
        .filter((arg) => arg.startsWith("--exclude=/"))
        .map((arg) => arg.slice("--exclude=/".length).replace(/\/$/, ""));
    let failed = false;
    /** @param {string} directory */
    function walk(directory) {
        fs.mkdirSync(path.join(to, directory), { recursive: true });
        for (const entry of fs.readdirSync(path.join(from, directory), { withFileTypes: true })) {
            const name = path.join(directory, entry.name);
            if (excluded.includes(name)) {
                continue;
            }
            if (entry.isDirectory()) {
                walk(name);
                continue;
            }
            const source = path.join(from, name);
            const destination = path.join(to, name);
            const { size, mtime } = fs.statSync(source);
            if (fs.existsSync(destination)) {
                const existing = fs.statSync(destination);
                const seconds = (/** @type {Date} */ date) => Math.floor(date.getTime() / 1000);
                if (args.includes("--ignore-existing")
                    || (existing.size === size && seconds(existing.mtime) === seconds(mtime))) {
                    continue;
                }
            }
            if (unreadable.has(source)) {
                failed = true;
                continue;
            }
            fs.copyFileSync(source, destination);
            fs.utimesSync(destination, mtime, mtime);
        }
    }
    walk("");
    if (failed) {
        throw new Error("some files/attrs were not transferred (code 23)");
    }
    return { stdout: "", stderr: "" };
}

/**
 * @param {string} root
 * @returns {string[]} The path of every file under `root`, relative to it.
 */
function filesUnder(root) {
    return fs.readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
        .sort();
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

describe("saving a file while assets are synchronized", () => {
    function getTestCapabilities() {
        const capabilities = getMockedRootCapabilities();
        stubEnvironment(capabilities);
        stubLogger(capabilities);
        stubDatetime(capabilities);
        ensureLiveDatabaseDirectory(capabilities);
        const local = capabilities.environment.eventLogAssetsDirectory();
        const remote = capabilities.environment.eventLogAssetsRepository();
        fs.mkdirSync(local, { recursive: true });
        fs.mkdirSync(remote, { recursive: true });
        capabilities.rsync.call = async (/** @type {string[]} */ ...args) => rsyncStandIn(new Set(), args);
        const event = makeEvent("1");
        const attachment = asset.make(event, makeFromBuffer("audio.webm", Buffer.from("whole recording")));
        const save = () => transaction(capabilities, async (storage) => { storage.addEntry(event, [attachment]); });
        return { capabilities, local, remote, attachment, save };
    }

    test("a half-written file is not synchronized, and the whole one reaches both sides", async () => {
        const { capabilities, local, remote, attachment, save } = getTestCapabilities();
        const target = asset.targetPath(capabilities, attachment);
        const { writeBuffer } = capabilities.writer;
        capabilities.writer.writeBuffer = async (/** @type {*} */ file, /** @type {Buffer} */ data) => {
            fs.writeFileSync(file.path, data.subarray(0, 5));
            expect(fs.existsSync(target)).toBe(false);
            await synchronize(capabilities);
            expect(filesUnder(remote)).toEqual([]);
            await writeBuffer(file, data);
        };

        await save();
        await synchronize(capabilities);

        const relativePath = path.relative(local, target);
        expect(filesUnder(local)).toEqual([relativePath]);
        expect(filesUnder(remote)).toEqual([relativePath]);
        expect(fs.readFileSync(target, "utf8")).toBe("whole recording");
        expect(fs.readFileSync(path.join(remote, relativePath), "utf8")).toBe("whole recording");
    });

    test("a file which could not be written leaves nothing behind", async () => {
        const { capabilities, local, save } = getTestCapabilities();
        capabilities.writer.writeBuffer = async (/** @type {*} */ file) => {
            fs.writeFileSync(file.path, "who");
            throw new Error("no space left");
        };

        await expect(save()).rejects.toThrow("no space left");

        expect(filesUnder(local)).toEqual([]);
    });

    test("what a crash left of a file is not synchronized, and is deleted at the next start", async () => {
        const { capabilities, local, remote, save } = getTestCapabilities();
        await save();
        const [saved] = filesUnder(local);
        capabilities.writer.writeBuffer = async (/** @type {*} */ file) => {
            fs.writeFileSync(file.path, "who");
            throw new Error("crash");
        };
        const { deleteFile } = capabilities.deleter;
        capabilities.deleter.deleteFile = async () => { throw new Error("crashed already"); };
        const event = makeEvent("2");
        const attachment = asset.make(event, makeFromBuffer("audio.webm", Buffer.from("whole")));
        await expect(transaction(capabilities, async (storage) => { storage.addEntry(event, [attachment]); }))
            .rejects.toThrow("crash");
        capabilities.deleter.deleteFile = deleteFile;
        expect(filesUnder(local)).toHaveLength(2);

        await synchronize(capabilities);
        expect(filesUnder(remote)).toEqual([saved]);

        await deleteUnfinishedAssets(capabilities);
        expect(filesUnder(local)).toEqual([saved]);
        await deleteUnfinishedAssets(capabilities);
        expect(capabilities.logger.logWarning).not.toHaveBeenCalledWith(expect.anything(), "Failed to delete unfinished assets");
    });
});

describe("a damaged copy on one side", () => {
    const photo = path.join("2024-01", "01", "1", "photo.jpg");
    const recording = path.join("2024-01", "01", "2", "audio.webm");
    /** @type {string} */
    let root;
    /** @type {Set<string>} */
    let unreadable;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "assets-sync-"));
        unreadable = new Set();
        for (const side of ["server", "a", "b"]) {
            put(side, photo, "good photo");
        }
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** @param {string} side @param {string} name @param {string} content */
    function put(side, name, content) {
        fs.mkdirSync(path.dirname(path.join(root, side, name)), { recursive: true });
        fs.writeFileSync(path.join(root, side, name), content);
    }

    /** @param {string} side @param {string} name */
    function read(side, name) {
        return fs.readFileSync(path.join(root, side, name), "utf8");
    }

    /** @param {string} device */
    async function sync(device) {
        await synchronize({
            rsync: { call: async (/** @type {string[]} */ ...args) => rsyncStandIn(unreadable, args) },
            logger: { logInfo: jest.fn() },
            checker: { directoryExists: async () => null },
            environment: {
                workingDirectory: () => path.join(root, device + "-working"),
                eventLogAssetsDirectory: () => path.join(root, device),
                eventLogAssetsRepository: () => path.join(root, "server"),
            },
        });
    }

    test("a truncated server file does not replace the good copies", async () => {
        put("server", photo, "go");
        await sync("a");
        await sync("b");
        expect([read("a", photo), read("b", photo)]).toEqual(["good photo", "good photo"]);
    });

    test("a truncated local file does not replace the server's", async () => {
        put("a", photo, "go");
        await sync("a");
        expect(read("server", photo)).toBe("good photo");
    });

    test("a file lost on one side is put back from the other", async () => {
        fs.rmSync(path.join(root, "server", photo));
        await sync("a");
        expect(read("server", photo)).toBe("good photo");
        fs.rmSync(path.join(root, "a", photo));
        await sync("a");
        expect(read("a", photo)).toBe("good photo");
    });

    test("an unreadable server file does not keep new files from the server, and is reported", async () => {
        put("server", recording, "x");
        unreadable.add(path.join(root, "server", recording));
        const added = path.join("2024-01", "02", "3", "new.jpg");
        put("a", added, "new photo");

        const failure = await sync("a").then(() => undefined, (error) => error);

        expect(isAssetsSynchronizationError(failure)).toBe(true);
        expect(failure.message).toContain("Failed to pull assets from remote");
        expect(failure.message).not.toContain("push");
        expect(read("server", added)).toBe("new photo");
    });
});
