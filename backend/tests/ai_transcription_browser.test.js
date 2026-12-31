/**
 * Tests for what ai/transcription hands the Gemini and OpenAI libraries: a Node
 * installation passes the file's path and stream; the browser build passes the file's
 * bytes, typed with the recording's MIME type.
 */

jest.mock("@google/genai", () => {
    const actual = jest.requireActual("@google/genai");
    return {
        ...actual,
        GoogleGenAI: jest.fn(),
    };
});
jest.mock("openai", () => ({
    OpenAI: jest.fn(),
}));

const { GoogleGenAI } = require("@google/genai");
const { OpenAI } = require("openai");
const { make } = require("../src/ai/transcription");
const { makeMissingDataError, isMissingDataError } = require("../src/missing_data");

const RECORDING = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 250, 251]);

function makeCapabilities(bytes = RECORDING) {
    return {
        environment: {
            geminiApiKey: jest.fn().mockReturnValue("gemini-key"),
            openaiAPIKey: jest.fn().mockReturnValue("openai-key"),
        },
        sleeper: { sleep: jest.fn().mockResolvedValue(undefined) },
        logger: { logWarning: jest.fn(), logError: jest.fn(), logInfo: jest.fn(), logDebug: jest.fn() },
        reader: { readFileAsBuffer: jest.fn().mockResolvedValue(Buffer.from(bytes)) },
    };
}

function setupGemini() {
    const uploaded = { uri: "https://example.invalid/files/f1", mimeType: "audio/webm", name: "files/f1", state: "ACTIVE" };
    const upload = jest.fn().mockResolvedValue(uploaded);
    const generateContent = jest.fn().mockResolvedValue({
        candidates: [{ content: { parts: [{ audioTranscription: { text: "words" } }] }, finishReason: "STOP" }],
    });
    GoogleGenAI.mockImplementation(() => ({
        files: { upload, get: jest.fn().mockResolvedValue(uploaded), delete: jest.fn().mockResolvedValue({}) },
        models: { generateContent },
    }));
    return { upload, generateContent };
}

function setupOpenAI() {
    const create = jest.fn().mockResolvedValue({ text: "fragment words" });
    OpenAI.mockImplementation(() => ({ audio: { transcriptions: { create } } }));
    return { create };
}

async function bytesOf(blob) {
    return new Uint8Array(await blob.arrayBuffer());
}

describe("ai/transcription audio inputs", () => {
    afterEach(() => {
        delete globalThis.VOLODYSLAV_BUILD;
        jest.clearAllMocks();
    });

    describe("in a Node installation", () => {
        it("uploads the recording to Gemini by its path, reading nothing itself", async () => {
            const { upload } = setupGemini();
            const capabilities = makeCapabilities();
            await make(() => capabilities).transcribeStream({ path: "/assets/diary-audio.webm" });
            expect(upload).toHaveBeenCalledWith({ file: "/assets/diary-audio.webm", config: { mimeType: "audio/webm" } });
            expect(capabilities.reader.readFileAsBuffer).not.toHaveBeenCalled();
        });

        it("hands OpenAI the file's own stream, with a client from the key alone", async () => {
            const { create } = setupOpenAI();
            const capabilities = makeCapabilities();
            const stream = { path: "/tmp/x/diary.wav" };
            const signal = new AbortController().signal;
            await make(() => capabilities).transcribeStreamPreciseDetailed(stream, signal);
            expect(OpenAI).toHaveBeenCalledWith({ apiKey: "openai-key" });
            expect(create).toHaveBeenCalledTimes(1);
            expect(create.mock.calls[0][0].file).toBe(stream);
            expect(create.mock.calls[0][1]).toEqual({ signal });
            expect(capabilities.reader.readFileAsBuffer).not.toHaveBeenCalled();
        });
    });

    describe("in the browser build", () => {
        beforeEach(() => {
            globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "v0.1.0-1-gabcdef1" };
        });

        it.each([
            ["/assets/diary-audio.webm", "audio/webm"],
            ["/assets/diary-audio.m4a", "audio/mp4"],
            ["/assets/diary-audio.ogg", "audio/ogg"],
            ["/assets/diary.wav", "audio/wav"],
        ])("uploads %s to Gemini as its bytes, typed %s", async (filePath, mimeType) => {
            const { upload, generateContent } = setupGemini();
            const capabilities = makeCapabilities();
            const text = await make(() => capabilities).transcribeStream({ path: filePath });
            expect(text).toBe("words");
            expect(capabilities.reader.readFileAsBuffer).toHaveBeenCalledWith(filePath);
            expect(upload).toHaveBeenCalledTimes(1);
            const { file, config } = upload.mock.calls[0][0];
            expect(typeof file).not.toBe("string");
            expect(file).toBeInstanceOf(Blob);
            expect(file.type).toBe(mimeType);
            expect(await bytesOf(file)).toEqual(RECORDING);
            expect(config).toEqual({ mimeType });
            expect(generateContent).toHaveBeenCalledTimes(1);
        });

        it("hands OpenAI the fragment as a File named like its file, typed by its extension", async () => {
            const { create } = setupOpenAI();
            const capabilities = makeCapabilities();
            const signal = new AbortController().signal;
            const result = await make(() => capabilities).transcribeStreamPreciseDetailed({ path: "/tmp/abc/diary.wav" }, signal);
            expect(result.text).toBe("fragment words");
            expect(OpenAI).toHaveBeenCalledWith({ apiKey: "openai-key", dangerouslyAllowBrowser: true });
            const { file, model, response_format } = create.mock.calls[0][0];
            expect(file).toBeInstanceOf(File);
            expect(file.name).toBe("diary.wav");
            expect(file.type).toBe("audio/wav");
            expect(await bytesOf(file)).toEqual(RECORDING);
            expect(model).toBe("gpt-4o-transcribe");
            expect(response_format).toBe("json");
            expect(create.mock.calls[0][1]).toEqual({ signal });
        });

        it("lets a recording kept on vau.place only fail as missing data, uploading nothing", async () => {
            const { upload } = setupGemini();
            const capabilities = makeCapabilities();
            capabilities.reader.readFileAsBuffer.mockRejectedValue(
                makeMissingDataError("/assets/diary-audio.webm", "ab".repeat(32), "media")
            );
            const error = await make(() => capabilities).transcribeStream({ path: "/assets/diary-audio.webm" }).catch((e) => e);
            expect(isMissingDataError(error)).toBe(true);
            expect(upload).not.toHaveBeenCalled();
        });
    });
});
