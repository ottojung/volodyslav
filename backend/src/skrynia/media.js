/**
 * Photos, audio and other media in the grant store (`docs/specs/skrynia-media.md`).
 *
 * A file is stored at its asset path as chunks of `CHUNK_BYTES` and a manifest written
 * last, so the manifest's presence means the file is complete. Every write is a
 * `create` of an immutable object, so an interrupted upload resumes by writing again.
 */

const { concatBytes, fromUtf8, sha256Hex, utf8 } = require("./bytes");
const { CHUNK_BYTES } = require("./segments");
const { createImmutable, readImmutable } = require("./immutable");
const { mediaFolder } = require("./layout");
const { listAll } = require("./client");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */

/**
 * One media file, named by where it belongs.
 * @typedef {object} MediaItem
 * @property {string} month - `YYYY-MM`
 * @property {string} day - `DD`
 * @property {string} eventId
 * @property {string} filename
 */

/**
 * @typedef {object} MediaManifest
 * @property {string} name
 * @property {string} type
 * @property {number} bytes
 * @property {string} sha256
 * @property {Array<{ sha256: string, bytes: number }>} chunks
 */

class MediaIntegrityError extends Error {
    /** @param {string} message */
    constructor(message) {
        super(message);
        this.name = "MediaIntegrityError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is MediaIntegrityError}
 */
function isMediaIntegrityError(object) {
    return object instanceof MediaIntegrityError;
}

const TYPES = {
    ".webm": "audio/webm", ".weba": "audio/webm", ".ogg": "audio/ogg", ".opus": "audio/ogg", ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4", ".wav": "audio/wav", ".flac": "audio/flac", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic", ".mp4": "video/mp4",
};

/**
 * @param {string} filename
 * @returns {string}
 */
function mediaTypeOf(filename) {
    const dot = filename.lastIndexOf(".");
    const extension = dot < 0 ? "" : filename.slice(dot).toLowerCase();
    for (const [known, type] of Object.entries(TYPES)) {
        if (known === extension) return type;
    }
    return "application/octet-stream";
}

/**
 * Upload one file: chunks first, manifest last.
 * @param {GrantClient} client
 * @param {string} token - A token with `create` on `R/a/*`.
 * @param {Root} root
 * @param {MediaItem} item
 * @param {Uint8Array} bytes
 * @returns {Promise<void>}
 */
async function uploadMedia(client, token, root, item, bytes) {
    const folder = mediaFolder(root, item);
    /** @type {Array<{ sha256: string, bytes: number }>} */
    const chunks = [];
    for (let at = 0, i = 0; at < bytes.length || i === 0; at += CHUNK_BYTES, i += 1) {
        const chunk = bytes.subarray(at, at + CHUNK_BYTES);
        await createImmutable(client, token, folder + "/c" + String(i), chunk);
        chunks.push({ sha256: sha256Hex(chunk), bytes: chunk.length });
        if (bytes.length === 0) break;
    }
    const manifest = utf8(JSON.stringify({
        format: 1, name: item.filename, type: mediaTypeOf(item.filename),
        bytes: bytes.length, sha256: sha256Hex(bytes), chunks,
    }));
    await createImmutable(client, token, folder + "/m", manifest);
}

/**
 * A stored manifest's JSON, or a `MediaIntegrityError` when its bytes are not JSON text,
 * as a damaged or foreign object's are.
 * @param {Uint8Array} bytes
 * @param {string} what - The manifest, for the message.
 * @returns {unknown}
 */
function manifestJson(bytes, what) {
    try {
        return JSON.parse(fromUtf8(bytes));
    } catch (error) {
        throw new MediaIntegrityError(what + " is not readable: " + String(error));
    }
}

/**
 * @param {Uint8Array} bytes
 * @param {MediaItem} item
 * @returns {MediaManifest}
 */
function parseManifest(bytes, item) {
    const value = manifestJson(bytes, "manifest of " + item.filename);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new MediaIntegrityError("malformed manifest");
    const name = "name" in value ? value.name : undefined;
    const type = "type" in value ? value.type : undefined;
    const size = "bytes" in value ? value.bytes : undefined;
    const sha = "sha256" in value ? value.sha256 : undefined;
    const chunks = "chunks" in value ? value.chunks : undefined;
    if (name !== item.filename || typeof type !== "string" || typeof size !== "number" || typeof sha !== "string" ||
        !Array.isArray(chunks)) {
        throw new MediaIntegrityError("manifest of " + item.filename + " is malformed");
    }
    return {
        name, type, bytes: size, sha256: sha,
        chunks: chunks.map((c) => {
            const chunkSha = c !== null && typeof c === "object" && "sha256" in c ? c.sha256 : undefined;
            const chunkBytes = c !== null && typeof c === "object" && "bytes" in c ? c.bytes : undefined;
            if (typeof chunkSha !== "string" || typeof chunkBytes !== "number") {
                throw new MediaIntegrityError("manifest of " + item.filename + " has a malformed chunk");
            }
            return { sha256: chunkSha, bytes: chunkBytes };
        }),
    };
}

/**
 * The manifest of one stored file, read and checked for shape.
 * @param {GrantClient} client
 * @param {Root} root
 * @param {MediaItem} item
 * @returns {Promise<MediaManifest>}
 */
async function readMediaManifest(client, root, item) {
    return parseManifest((await client.get(mediaFolder(root, item) + "/m")).value, item);
}

/**
 * Download one file and check it whole.
 * @param {GrantClient} client
 * @param {Root} root
 * @param {MediaItem} item
 * @returns {Promise<{ manifest: MediaManifest, bytes: Uint8Array }>}
 */
async function downloadMedia(client, root, item) {
    const folder = mediaFolder(root, item);
    const manifest = parseManifest((await client.get(folder + "/m")).value, item);
    /** @type {Array<Uint8Array>} */
    const parts = [];
    for (let i = 0; i < manifest.chunks.length; i += 1) {
        const chunk = manifest.chunks[i];
        if (chunk === undefined) continue;
        parts.push(await readImmutable(client, folder + "/c" + String(i), chunk.sha256));
    }
    const bytes = concatBytes(parts);
    if (bytes.length !== manifest.bytes || sha256Hex(bytes) !== manifest.sha256) {
        throw new MediaIntegrityError("media " + item.filename + " does not reassemble");
    }
    return { manifest, bytes };
}

/**
 * The names of the files stored for one event, read from their manifests. A file
 * whose manifest is missing is still uploading and is left out.
 * @param {GrantClient} client
 * @param {string} token - A token with `list` and `get` on the media keys.
 * @param {Root} root
 * @param {{ month: string, day: string, eventId: string }} event
 * @returns {Promise<Array<string>>}
 */
async function listEventMedia(client, token, root, event) {
    const folder = mediaFolder(root, { ...event, filename: "x" }).replace(/\/x$/, "");
    const keys = await listAll(client, token, folder + "/*");
    /** @type {Array<string>} */
    const names = [];
    for (const key of keys) {
        if (!key.endsWith("/m")) continue;
        const value = manifestJson((await client.get(key)).value, "manifest " + key);
        const name = value !== null && typeof value === "object" && "name" in value ? value.name : undefined;
        if (typeof name !== "string") throw new MediaIntegrityError("manifest " + key + " has no name");
        if (mediaFolder(root, { ...event, filename: name }) + "/m" !== key) {
            throw new MediaIntegrityError("manifest " + key + " names " + name);
        }
        names.push(name);
    }
    return names.sort();
}

module.exports = {
    downloadMedia,
    listEventMedia,
    isMediaIntegrityError,
    mediaTypeOf,
    readMediaManifest,
    uploadMedia,
};
