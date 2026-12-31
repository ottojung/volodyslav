/**
 * The AI keys of a browser installation (`src/browser/device_keys.js`): an AI call
 * without its key says, in plain words, which key is missing and where it is entered.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const express = require("express");
const { openHost } = require("../src/browser/host");
const { isMissingDeviceKeyError, withDeviceKeys } = require("../src/browser/device_keys");
const environmentCapability = require("../src/environment");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubLogger } = require("./stubs");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

const OPENAI = "VOLODYSLAV_OPENAI_API_KEY";
const GEMINI = "VOLODYSLAV_GEMINI_API_KEY";
const NO_OPENAI_KEY = "There is no OpenAI API key on this device. Add it in Manage Config, under “AI keys on this device”.";
const NO_GEMINI_KEY = "There is no Gemini API key on this device. Add it in Manage Config, under “AI keys on this device”.";

/** @type {Record<string, string | undefined>} */
const saved = {};
beforeEach(() => {
    saved[OPENAI] = process.env[OPENAI];
    saved[GEMINI] = process.env[GEMINI];
});
afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

/**
 * A browser engine whose page handed it the keys in `keys`, as `bridge.js` does.
 * @param {Record<string, string>} keys
 */
async function openApp(keys) {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-browser-keys-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
    const { capabilities } = await openHost({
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
        environment: keys,
        makeRoot: getMockedRootCapabilities,
        nowMillis: () => 0,
    });
    capabilities.environment = {
        ...capabilities.environment,
        workingDirectory: () => "/vy/wd",
        eventLogAssetsDirectory: () => "/vy/assets",
        hostname: () => "browser",
        analyzerHostname: () => "browser",
    };
    stubLogger(capabilities);
    stubDatetime(capabilities);
    await joinHost(capabilities, await makeSkryniaWorld(), "browser", {});
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await routeMounts(capabilities)) app.use(path, router);
    app.use(routeErrorHandler(capabilities));
    return { app, capabilities };
}

const decoder = new TextDecoder();

/** @param {{ body: Uint8Array }} response */
function jsonOf(response) {
    return JSON.parse(decoder.decode(response.body));
}

/**
 * Post a diary entry with a recording, as the audio diary does, and answer its id.
 * @param {{ handle: (request: object) => Promise<{ status: number, body: Uint8Array }> }} app
 */
async function postRecordedEntry(app) {
    const posted = await app.handle({
        method: "POST",
        url: "/api/entries",
        headers: { "content-type": "multipart/form-data" },
        form: [
            { name: "rawInput", value: "diary [audiorecording]" },
            { name: "clientTimezone", value: "UTC" },
            { name: "files", file: { bytes: new TextEncoder().encode("recorded audio"), filename: "diary-audio.webm", type: "audio/webm" } },
        ],
    });
    expect(posted.status).toBe(201);
    const listed = jsonOf(await app.handle({ method: "GET", url: "/api/entries", headers: {} })).results;
    expect(listed).toHaveLength(1);
    return listed[0].id;
}

describe("the keys of a browser installation", () => {
    test("a key never entered is refused in plain words, and one entered later is used", () => {
        process.env[OPENAI] = "";
        process.env[GEMINI] = "";
        const environment = withDeviceKeys(environmentCapability.make());
        expect(() => environment.openaiAPIKey()).toThrow(NO_OPENAI_KEY);
        expect(() => environment.geminiApiKey()).toThrow(NO_GEMINI_KEY);
        let caught;
        try { environment.geminiApiKey(); } catch (error) { caught = error; }
        expect(isMissingDeviceKeyError(caught)).toBe(true);
        expect(String(caught)).not.toMatch(/environment|VOLODYSLAV_|\$/i);

        // The page hands a key saved in Manage Config to the running engine.
        process.env[OPENAI] = "sk-synthetic-openai";
        process.env[GEMINI] = "synthetic-gemini";
        expect(environment.openaiAPIKey()).toBe("sk-synthetic-openai");
        expect(environment.geminiApiKey()).toBe("synthetic-gemini");
    });

    test("a key of spaces only counts as none", () => {
        process.env[OPENAI] = "   ";
        const environment = withDeviceKeys(environmentCapability.make());
        expect(() => environment.openaiAPIKey()).toThrow(NO_OPENAI_KEY);
    });

    test("a recording's transcription without a Gemini key says which key is missing and where it goes", async () => {
        const { app, capabilities } = await openApp({ [OPENAI]: "", [GEMINI]: "" });
        const id = await postRecordedEntry(app);
        const answer = await app.handle({ method: "GET", url: `/api/entries/${id}/additional-properties?property=transcription`, headers: {} });
        expect(answer.status).toBe(200);
        expect(jsonOf(answer)).toEqual({ errors: { transcription: NO_GEMINI_KEY } });
        // The call was refused before any request left the engine.
        expect(capabilities.aiTranscription.transcribeStream).toHaveBeenCalledTimes(1);
    });

    test("the engine's environment refuses each missing key, so every AI call says the same", async () => {
        const { capabilities } = await openApp({ [OPENAI]: "", [GEMINI]: "" });
        expect(() => capabilities.environment.openaiAPIKey()).toThrow(NO_OPENAI_KEY);
        expect(() => capabilities.environment.geminiApiKey()).toThrow(NO_GEMINI_KEY);
        await expect(capabilities.aiDiaryQuestions.generateQuestions("I went for a walk.", [])).rejects.toThrow(NO_OPENAI_KEY);
    });
});
