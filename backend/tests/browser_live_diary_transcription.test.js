/**
 * A live diary's audio window transcribed on the browser host
 * (`docs/specs/skrynia-browser-runtime.md`, "How this branch builds it"): the temporary
 * file is made in the virtual file system's temporary directory, its stream says it is
 * open, and OpenAI is handed the window's bytes as a named, typed File.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");
jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.mock("openai", () => ({
    OpenAI: jest.fn(),
}));

const { OpenAI } = require("openai");
const { openHost } = require("../src/browser/host");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubLogger } = require("./stubs");
const { transcribeBuffer } = require("../src/live_diary/transcribe_utils");
const { buildWav } = require("../src/live_diary/wav_utils");

jest.setTimeout(60000);

async function openBrowserHost() {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-browser-live-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
    const opened = await openHost({
        openFsLevel: () => ({
            open: async () => {},
            get: async (key) => fsStore.get(key),
            batch: async (operations) => {
                for (const op of operations) {
                    if (op.type === "put") fsStore.set(op.key, op.value);
                    else fsStore.delete(op.key);
                }
            },
            iterator: async function* iterator({ gte, lt }) {
                for (const [key, value] of [...fsStore].sort()) if (key >= gte && key < lt) yield [key, value];
            },
        }),
        engineLevelLocation: (name) => realPath.join(levels, name),
        dropLevel: async (name) => { realFs.rmSync(realPath.join(levels, name), { recursive: true, force: true }); },
        environment: { VOLODYSLAV_OPENAI_API_KEY: "device-openai-key" },
        makeRoot: getMockedRootCapabilities,
        nowMillis: () => 0,
    });
    stubLogger(opened.capabilities);
    stubDatetime(opened.capabilities);
    return { ...opened, levels };
}

describe("live diary transcription on the browser host", () => {
    const saved = process.env.VOLODYSLAV_OPENAI_API_KEY;
    afterEach(() => {
        delete globalThis.VOLODYSLAV_BUILD;
        if (saved === undefined) delete process.env.VOLODYSLAV_OPENAI_API_KEY;
        else process.env.VOLODYSLAV_OPENAI_API_KEY = saved;
        jest.clearAllMocks();
    });

    test("the host's file system has the temporary directory Node always has", async () => {
        const { capabilities, vfs, levels } = await openBrowserHost();
        const made = await capabilities.creator.createTemporaryDirectory();
        expect(realPath.dirname(made)).toBe(os.tmpdir());
        expect((await vfs.promises.stat(made)).isDirectory()).toBe(true);
        realFs.rmSync(levels, { recursive: true, force: true });
    });

    test("a window's WAV goes to OpenAI as a File of its bytes, and its transcript comes back", async () => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "v0.1.0-1-gabcdef1" };
        const create = jest.fn().mockResolvedValue({ text: "  window words  " });
        OpenAI.mockImplementation(() => ({ audio: { transcriptions: { create } } }));
        const { capabilities, levels } = await openBrowserHost();
        const pcm = Buffer.alloc(3200);
        for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 20)), i);
        const wav = buildWav(pcm, 16000, 1, 16);

        const transcript = await transcribeBuffer(wav, "audio/wav", capabilities, new AbortController().signal);

        expect(transcript).toBe("window words");
        expect(OpenAI).toHaveBeenCalledWith({ apiKey: "device-openai-key", dangerouslyAllowBrowser: true });
        expect(create).toHaveBeenCalledTimes(1);
        const { file } = create.mock.calls[0][0];
        expect(file).toBeInstanceOf(File);
        expect(file.name).toBe("diary.wav");
        expect(file.type).toBe("audio/wav");
        expect(Buffer.from(await file.arrayBuffer()).equals(wav)).toBe(true);
        realFs.rmSync(levels, { recursive: true, force: true });
    });
});
