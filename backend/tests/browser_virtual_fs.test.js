/**
 * The browser's virtual file system (`docs/specs/skrynia-browser-runtime.md`, "Storage").
 */

const { isRestoredContentsMismatchError, makeVirtualFs } = require("../src/browser/virtual_fs");
const { isMissingDataError } = require("../src/missing_data");
const { sha256 } = require("../src/browser/sha256");
const cryptoShim = require("../src/browser/shims/crypto");
const posix = require("../src/browser/posix_path");
const nodePath = require("path");
const nodeCrypto = require("crypto");

/** A backing held in a Map, with the dropped Level names recorded. */
function memoryBacking() {
    /** @type {Map<string, Uint8Array>} */
    const map = new Map();
    /** @type {Array<string>} */
    const dropped = [];
    return {
        map,
        dropped,
        backing: {
            /** @param {string} key */
            get: async (key) => map.get(key),
            /** @param {Array<{ type: 'put', key: string, value: Uint8Array } | { type: 'del', key: string }>} operations */
            batch: async (operations) => {
                for (const op of operations) {
                    if (op.type === "put") map.set(op.key, op.value);
                    else map.delete(op.key);
                }
            },
            metadata: async function* metadata() {
                for (const [key, value] of [...map].sort()) if (key.startsWith("m")) yield [key, value];
            },
            /** @param {string} name */
            dropLevel: async (name) => { dropped.push(name); },
        },
    };
}

const clock = { now: () => 1000 };

describe("virtual file system", () => {
    test("a file or directory opened to sync it syncs, and a missing one is refused", async () => {
        const { backing } = memoryBacking();
        const fs = await makeVirtualFs(backing, clock);
        await fs.promises.mkdir("/w", { recursive: true });
        await fs.promises.writeFile("/w/a.txt", "a");
        for (const target of ["/w/a.txt", "/w"]) {
            const handle = await fs.promises.open(target);
            await handle.sync();
            await handle.close();
        }
        await expect(fs.promises.open("/w/missing")).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("files and directories behave like Node's, with Node's error codes", async () => {
        const { backing } = memoryBacking();
        const fs = await makeVirtualFs(backing, clock);
        await fs.promises.mkdir("/w/a/b", { recursive: true });
        await fs.promises.writeFile("/w/a/b/f.txt", "hello");
        await fs.promises.appendFile("/w/a/b/f.txt", " world");
        expect(await fs.promises.readFile("/w/a/b/f.txt", "utf8")).toBe("hello world");
        expect((await fs.promises.stat("/w/a/b/f.txt")).size).toBe(11);
        expect((await fs.promises.stat("/w/a")).isDirectory()).toBe(true);
        expect(await fs.promises.readdir("/w/a")).toEqual(["b"]);
        await expect(fs.promises.stat("/w/nope")).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.promises.writeFile("/w/x/y.txt", "no parent")).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.promises.rm("/w/a")).rejects.toMatchObject({ code: "ENOTEMPTY" });
        await fs.promises.copyFile("/w/a/b/f.txt", "/w/g.txt");
        await fs.promises.unlink("/w/a/b/f.txt");
        expect(await fs.promises.readdir("/w/a/b")).toEqual([]);
        expect(await fs.promises.readFile("/w/g.txt", "utf8")).toBe("hello world");
        const temp = await fs.promises.mkdtemp("/w/tmp-");
        expect(temp).toMatch(/^\/w\/tmp-[a-z]{6}$/);
    });

    test("it keeps everything across a restart", async () => {
        const { backing } = memoryBacking();
        const first = await makeVirtualFs(backing, clock);
        await first.promises.mkdir("/w", { recursive: true });
        await first.promises.writeFile("/w/f", "kept");
        const name = first.levelNameFor("/w/db");
        await first.settled();
        const second = await makeVirtualFs(backing, clock);
        expect(await second.promises.readFile("/w/f", "utf8")).toBe("kept");
        expect(second.levelNameFor("/w/db")).toBe(name);
    });

    test("renaming a directory moves its Level mount, and deleting it drops the database", async () => {
        const { backing, dropped } = memoryBacking();
        const fs = await makeVirtualFs(backing, clock);
        const staged = fs.levelNameFor("/w/staging/db");
        await fs.promises.rename("/w/staging", "/w/live");
        expect(fs.levelNameFor("/w/live/db")).toBe(staged);
        await expect(fs.promises.stat("/w/staging")).rejects.toMatchObject({ code: "ENOENT" });
        await fs.promises.rm("/w/live", { recursive: true });
        expect(dropped).toEqual([staged]);
        expect(fs.levelNameFor("/w/live/db")).not.toBe(staged);
    });

    test("renaming onto a non-empty directory fails, as on disk", async () => {
        const { backing } = memoryBacking();
        const fs = await makeVirtualFs(backing, clock);
        await fs.promises.mkdir("/a", { recursive: true });
        await fs.promises.mkdir("/b", { recursive: true });
        await fs.promises.writeFile("/b/f", "x");
        await expect(fs.promises.rename("/a", "/b")).rejects.toMatchObject({ code: "ENOTEMPTY" });
    });
});

describe("dropped file contents", () => {
    const photo = new Uint8Array(5000).map((_, i) => i % 251);
    const photoSha = nodeCrypto.createHash("sha256").update(photo).digest("hex");

    async function withPhoto() {
        const memory = memoryBacking();
        const fs = await makeVirtualFs(memory.backing, clock);
        await fs.promises.mkdir("/assets/2027-01/05/e1", { recursive: true });
        await fs.promises.writeFile("/assets/2027-01/05/e1/photo.jpg", photo);
        await fs.promises.writeFile("/assets/2027-01/05/e1/note.txt", "small");
        return { ...memory, fs };
    }

    test("keep the file's entry, count nothing, and read as MissingDataError until written back", async () => {
        const { fs, map } = await withPhoto();
        const before = await fs.promises.stat("/assets/2027-01/05/e1/photo.jpg");
        const listing = await fs.promises.readdir("/assets/2027-01/05/e1");
        expect(fs.contentBytes()).toBe(5005);

        const dropped = await fs.dropContents("/assets/2027-01/05/e1/photo.jpg", "R/a/m", () => true);
        expect(dropped).toEqual({ sha256: photoSha, source: "R/a/m" });
        expect(map.has("c/assets/2027-01/05/e1/photo.jpg")).toBe(false);
        expect(fs.contentBytes()).toBe(5);
        const after = await fs.promises.stat("/assets/2027-01/05/e1/photo.jpg");
        expect({ size: after.size, mtimeMs: after.mtimeMs, file: after.isFile() })
            .toEqual({ size: before.size, mtimeMs: before.mtimeMs, file: true });
        expect(await fs.promises.readdir("/assets/2027-01/05/e1")).toEqual(listing);
        expect(fs.droppedContents("/assets/2027-01/05/e1/photo.jpg")).toEqual(dropped);
        const error = await fs.promises.readFile("/assets/2027-01/05/e1/photo.jpg").catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
        expect(error).toMatchObject({ item: "media", sha256: photoSha, key: "/assets/2027-01/05/e1/photo.jpg" });
        expect(await fs.dropContents("/assets/2027-01/05/e1/photo.jpg", "R/a/m", () => true)).toBeUndefined();

        expect(await fs.restoreContents("/assets/2027-01/05/e1/photo.jpg", photo)).toBe(true);
        expect(await fs.promises.readFile("/assets/2027-01/05/e1/photo.jpg")).toEqual(photo);
        expect((await fs.promises.stat("/assets/2027-01/05/e1/photo.jpg")).mtimeMs).toBe(before.mtimeMs);
        expect(fs.contentBytes()).toBe(5005);
        expect(fs.droppedContents("/assets/2027-01/05/e1/photo.jpg")).toBeUndefined();
        expect(await fs.restoreContents("/assets/2027-01/05/e1/photo.jpg", photo)).toBe(false);
    });

    test("refuse other bytes, keep the drop across a restart and a rename, and let admit refuse", async () => {
        const { fs, backing } = await withPhoto();
        expect(await fs.dropContents("/assets/2027-01/05/e1/photo.jpg", "R/a/m", (sha) => sha !== photoSha)).toBeUndefined();
        expect(fs.droppedContents("/assets/2027-01/05/e1/photo.jpg")).toBeUndefined();
        await fs.dropContents("/assets/2027-01/05/e1/photo.jpg", "R/a/m", () => true);
        const other = Uint8Array.from(photo);
        other[0] = 7;
        const refused = await fs.restoreContents("/assets/2027-01/05/e1/photo.jpg", other).catch((e) => e);
        expect(isRestoredContentsMismatchError(refused)).toBe(true);
        await fs.promises.rename("/assets/2027-01/05/e1", "/assets/2027-01/05/e2");
        const reopened = await makeVirtualFs(backing, clock);
        expect(reopened.droppedContents("/assets/2027-01/05/e2/photo.jpg")).toEqual({ sha256: photoSha, source: "R/a/m" });
        expect((await reopened.promises.stat("/assets/2027-01/05/e2/photo.jpg")).size).toBe(5000);
        expect(isMissingDataError(await reopened.promises.readFile("/assets/2027-01/05/e2/photo.jpg").catch((e) => e))).toBe(true);
        await expect(reopened.dropContents("/assets/2027-01/05", "x", () => true)).rejects.toMatchObject({ code: "EISDIR" });
        await expect(reopened.dropContents("/nope", "x", () => true)).rejects.toMatchObject({ code: "ENOENT" });
    });
});

describe("browser shims", () => {
    test("SHA-256 matches Node's for several lengths", () => {
        for (const length of [0, 1, 55, 56, 63, 64, 65, 1000, 100000]) {
            const bytes = nodeCrypto.randomBytes(length);
            expect(Buffer.from(sha256(bytes)).toString("hex")).toBe(nodeCrypto.createHash("sha256").update(bytes).digest("hex"));
        }
        expect(cryptoShim.createHash("sha256").update("ab", "utf8").update("c").digest("hex"))
            .toBe(nodeCrypto.createHash("sha256").update("abc").digest("hex"));
    });

    test("the posix path module agrees with Node's on the forms the engine uses", () => {
        const cases = [["/a/b", "c"], ["/a/b/", "../c"], ["a", "b/../c"], ["/", "x"]];
        for (const [a, b] of cases) {
            expect(posix.join(a ?? "", b ?? "")).toBe(nodePath.posix.join(a ?? "", b ?? ""));
            expect(posix.resolve(a ?? "", b ?? "")).toBe(nodePath.posix.resolve("/", a ?? "", b ?? ""));
        }
        for (const p of ["/a/b.txt", "/a/b/", "b", "/", "a.tar.gz", ".hidden"]) {
            expect(posix.dirname(p)).toBe(nodePath.posix.dirname(p));
            expect(posix.basename(p)).toBe(nodePath.posix.basename(p));
            expect(posix.extname(p)).toBe(nodePath.posix.extname(p));
        }
        expect(posix.relative("/a/b/c", "/a/d")).toBe(nodePath.posix.relative("/a/b/c", "/a/d"));
    });
});
