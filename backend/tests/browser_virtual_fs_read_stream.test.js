/**
 * Read streams of the browser's virtual file system: the part of Node's `fs.ReadStream`
 * the engine uses (`docs/specs/skrynia-browser-runtime.md`, "Storage").
 */

const { makeVirtualFs } = require("../src/browser/virtual_fs");

function memoryBacking() {
    /** @type {Map<string, Uint8Array>} */
    const map = new Map();
    return {
        get: async (key) => map.get(key),
        batch: async (operations) => {
            for (const op of operations) {
                if (op.type === "put") map.set(op.key, op.value);
                else map.delete(op.key);
            }
        },
        metadata: async function* metadata() {
            for (const [key, value] of [...map].sort()) if (key.startsWith("m")) yield [key, value];
        },
        dropLevel: async () => undefined,
    };
}

const clock = { now: () => 1000 };

/**
 * The first of "open" and "error" the stream says.
 * @param {{ once: (event: string, listener: (error?: unknown) => void) => void }} stream
 */
function firstEvent(stream) {
    return new Promise((resolve) => {
        stream.once("open", () => resolve({ event: "open" }));
        stream.once("error", (error) => resolve({ event: "error", error }));
    });
}

describe("virtual file system read streams", () => {
    test("a stream of a file says it is open and reads the file's bytes", async () => {
        const fs = await makeVirtualFs(memoryBacking(), clock);
        await fs.promises.mkdir("/tmp/x", { recursive: true });
        await fs.promises.writeFile("/tmp/x/diary.wav", Uint8Array.from([82, 73, 70, 70]));
        const stream = fs.createReadStream("/tmp/x/diary.wav");
        expect(stream.path).toBe("/tmp/x/diary.wav");
        await expect(firstEvent(stream)).resolves.toEqual({ event: "open" });
        await expect(stream.bytes()).resolves.toEqual(Uint8Array.from([82, 73, 70, 70]));
        expect(stream.destroy()).toBeUndefined();
    });

    test("a stream of a file that is not there says so with Node's error code", async () => {
        const fs = await makeVirtualFs(memoryBacking(), clock);
        const stream = fs.createReadStream("/tmp/missing.wav");
        const first = await firstEvent(stream);
        expect(first.event).toBe("error");
        expect(first.error).toMatchObject({ code: "ENOENT", syscall: "open", path: "/tmp/missing.wav" });
    });

    test("a stream of a directory is refused as Node refuses it", async () => {
        const fs = await makeVirtualFs(memoryBacking(), clock);
        await fs.promises.mkdir("/tmp/d", { recursive: true });
        const first = await firstEvent(fs.createReadStream("/tmp/d"));
        expect(first).toMatchObject({ event: "error", error: { code: "EISDIR" } });
    });
});
