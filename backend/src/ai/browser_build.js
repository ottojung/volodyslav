/**
 * What the AI libraries need when the engine runs in a browser
 * (`docs/specs/skrynia-browser-runtime.md`, "AI keys").
 *
 * The browser build bundles the browser builds of the AI libraries and runs them in
 * the engine's worker. There:
 *   • the OpenAI library refuses to make a client unless it is told that running in a
 *     browser is intended. The key is this device's own, entered on its Manage Config
 *     screen, so it leaves the device only in requests to OpenAI itself;
 *   • neither library reads a file by its path or from a Node stream, so audio goes to
 *     them as its bytes, typed with the MIME type its file's extension names.
 *
 * A Node installation makes the same calls it always does: a client from the key alone,
 * the file's path for Gemini and the file's stream for OpenAI.
 */

const path = require("path");
const { OpenAI } = require("openai");
const { AITranscriptionError } = require("./transcription_gemini");
const { mimeTypeForPath } = require("./audio_mime_types");

/** @typedef {import('../filesystem/reader').FileReader} FileReader */

/**
 * @typedef {object} AudioReadCapabilities
 * @property {FileReader} reader - A file reader instance.
 */

/**
 * Whether this engine is the browser build: a constant the build carries
 * (`frontend/vite.config.js`), absent in a Node installation.
 * @returns {boolean}
 */
function isBrowserBuild() {
    return globalThis.VOLODYSLAV_BUILD?.browserOnly === true;
}

/**
 * An OpenAI client for `apiKey`.
 * @param {string} apiKey
 * @returns {OpenAI}
 */
function makeOpenAIClient(apiKey) {
    if (isBrowserBuild()) {
        return new OpenAI({ apiKey, dangerouslyAllowBrowser: true });
    }
    return new OpenAI({ apiKey });
}

/**
 * The bytes of the audio file at `filePath`, in a buffer of their own. Contents this
 * device keeps on vau.place only fail as `MissingDataError`, as every read does.
 * @param {AudioReadCapabilities} capabilities
 * @param {string} filePath
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
async function readAudioBytes(capabilities, filePath) {
    return Uint8Array.from(await capabilities.reader.readFileAsBuffer(filePath));
}

/**
 * What the Gemini library uploads for the audio file at `filePath`: the path in a Node
 * installation; in the browser build, the file's bytes as a Blob of type `mimeType`.
 * @param {AudioReadCapabilities} capabilities
 * @param {string} filePath
 * @param {string} mimeType
 * @returns {Promise<string | Blob>}
 */
async function geminiAudioUpload(capabilities, filePath, mimeType) {
    if (!isBrowserBuild()) {
        return filePath;
    }
    return new Blob([await readAudioBytes(capabilities, filePath)], { type: mimeType });
}

/**
 * What the OpenAI library uploads for the audio file `fileStream` reads: the stream in
 * a Node installation; in the browser build, the file's bytes as a File with the file's
 * own name, because OpenAI tells the audio format by the name's extension.
 * @param {AudioReadCapabilities} capabilities
 * @param {import('fs').ReadStream} fileStream
 * @returns {Promise<import('fs').ReadStream | File>}
 */
async function openAIAudioUpload(capabilities, fileStream) {
    if (!isBrowserBuild()) {
        return fileStream;
    }
    const filePath = fileStream.path;
    if (typeof filePath !== "string" || filePath.length === 0) {
        throw new AITranscriptionError("Audio file stream has no path", undefined);
    }
    const bytes = await readAudioBytes(capabilities, filePath);
    return new File([bytes], path.basename(filePath), { type: mimeTypeForPath(filePath) ?? "" });
}

module.exports = {
    isBrowserBuild,
    makeOpenAIClient,
    geminiAudioUpload,
    openAIAudioUpload,
};
