/**
 * A browser's cache folder on vau.place (`docs/specs/skrynia-local-storage-limit.md`,
 * "The cache folder", "Dropping: upload first, then drop", "Cleaning up").
 *
 * An item is named by the SHA-256 of its exact bytes: `R/c/<device>/<sha256>` for an
 * item of up to 4 MiB, and chunks `R/c/<device>/<sha256>.<i>` of 4 MiB for a larger
 * one, so a stub that holds the hash and the size names every chunk. Objects are
 * created once and never modified. The client's own acknowledgement check proves the
 * transfer, not the object, so every read here is checked against the item's hash.
 */

const { concatBytes, sha256Hex } = require("./bytes");
const { listAll } = require("./client");
const { isGrantUnknownOutcomeError, isRefusal } = require("./errors");
const layout = require("./layout");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {import('./layout').DeviceName} DeviceName */

/** The size of a chunk, the same limit as every other object Volodyslav writes. */
const CACHE_CHUNK_BYTES = 4 * 1024 * 1024;

/** The cache folder holds no object named by the item's hash (or one of its chunks). */
class CacheObjectMissingError extends Error {
    /** @param {string} sha256 */
    constructor(sha256) {
        super(`the cache folder holds no object for item ${sha256}`);
        this.name = "CacheObjectMissingError";
        this.sha256 = sha256;
    }
}

/** @param {unknown} object @returns {object is CacheObjectMissingError} */
function isCacheObjectMissingError(object) {
    return object instanceof CacheObjectMissingError;
}

/** The bytes read under the item's name are not the item: wrong size or hash. */
class CacheObjectDamagedError extends Error {
    /** @param {string} sha256 */
    constructor(sha256) {
        super(`the cache folder's object for item ${sha256} does not hold its bytes`);
        this.name = "CacheObjectDamagedError";
        this.sha256 = sha256;
    }
}

/** @param {unknown} object @returns {object is CacheObjectDamagedError} */
function isCacheObjectDamagedError(object) {
    return object instanceof CacheObjectDamagedError;
}

/** An upload's outcome could not be settled, because `head` got no answer either. */
class CacheUnreachableError extends Error {
    /** @param {string} key @param {unknown} cause */
    constructor(key, cause) {
        super(`could not tell whether ${key} is in the cache folder: ${cause instanceof Error ? cause.message : String(cause)}`);
        this.name = "CacheUnreachableError";
        this.key = key;
    }
}

/** @param {unknown} object @returns {object is CacheUnreachableError} */
function isCacheUnreachableError(object) {
    return object instanceof CacheUnreachableError;
}

/** The cache folder's grant, or an ancestor, refused a create for its limits. */
class CacheFolderFullError extends Error {
    /** @param {string} key */
    constructor(key) {
        super(`the space this browser may use on vau.place is full (creating ${key})`);
        this.name = "CacheFolderFullError";
        this.key = key;
    }
}

/** @param {unknown} object @returns {object is CacheFolderFullError} */
function isCacheFolderFullError(object) {
    return object instanceof CacheFolderFullError;
}

/** An object under the item's name holds other bytes and could not be replaced. */
class CacheUploadError extends Error {
    /** @param {string} key */
    constructor(key) {
        super(`the cache folder holds other bytes under ${key}, and they could not be replaced`);
        this.name = "CacheUploadError";
        this.key = key;
    }
}

/** @param {unknown} object @returns {object is CacheUploadError} */
function isCacheUploadError(object) {
    return object instanceof CacheUploadError;
}

/**
 * The objects one item is stored as: one object, or its chunks in order.
 * @param {number} size
 * @returns {Array<number | undefined>} - The chunk numbers, or `[undefined]` for one object.
 */
function piecesOf(size) {
    if (size <= CACHE_CHUNK_BYTES) return [undefined];
    return Array.from({ length: Math.ceil(size / CACHE_CHUNK_BYTES) }, (_, i) => i);
}

/**
 * Read one item of a device's cache folder, checked against its size and hash. Reads
 * need no token.
 * @param {GrantClient} client
 * @param {Root} root
 * @param {DeviceName} device
 * @param {string} sha256
 * @param {number} size
 * @returns {Promise<Uint8Array>}
 */
async function readCacheItem(client, root, device, sha256, size) {
    /** @type {Array<Uint8Array>} */
    const parts = [];
    for (const chunk of piecesOf(size)) {
        try {
            parts.push((await client.get(layout.cacheObjectKey(root, device, sha256, chunk))).value);
        } catch (error) {
            if (isRefusal(error, "object_not_found")) throw new CacheObjectMissingError(sha256);
            throw error;
        }
    }
    const bytes = concatBytes(parts);
    if (bytes.length !== size || sha256Hex(bytes) !== sha256) throw new CacheObjectDamagedError(sha256);
    return bytes;
}

/**
 * @param {GrantClient} client
 * @param {{ root: Root, device: DeviceName, token: string }} folder - The token is this
 *   browser's own token on its `G_cache` grant.
 */
function makeCacheFolder(client, folder) {
    /**
     * @param {string} sha256
     * @param {number | undefined} chunk
     */
    const keyOf = (sha256, chunk) => layout.cacheObjectKey(folder.root, folder.device, sha256, chunk);

    /**
     * What the folder holds under `key`, compared with `piece`.
     * @param {string} key
     * @param {Uint8Array} piece
     * @returns {Promise<{ found: 'same' } | { found: 'absent' } | { found: 'other', sha256: string }>}
     */
    async function settle(key, piece) {
        try {
            const meta = await client.head(key);
            if (meta.bytes === piece.length && meta.sha256 === sha256Hex(piece)) return { found: "same" };
            return { found: "other", sha256: meta.sha256 };
        } catch (error) {
            if (isRefusal(error, "object_not_found")) return { found: "absent" };
            throw new CacheUnreachableError(key, error);
        }
    }

    /**
     * Whether the folder holds exactly these bytes under `key` already, as `head` says.
     * No object is `false`: the create that follows settles it. No answer is
     * `CacheUnreachableError`, before any byte of the body is sent: a create would get
     * no answer either, so a folder that cannot be reached is never sent an item (the
     * test round of Dec 28 saw each drop pass send one, 45 to 79 KB, while it was down).
     * @param {string} key
     * @param {Uint8Array} piece
     * @returns {Promise<boolean>}
     */
    async function holdsAlready(key, piece) {
        try {
            const meta = await client.head(key);
            return meta.bytes === piece.length && meta.sha256 === sha256Hex(piece);
        } catch (error) {
            if (isRefusal(error, "object_not_found")) return false;
            if (isGrantUnknownOutcomeError(error)) throw new CacheUnreachableError(key, error);
            throw error;
        }
    }

    /**
     * Create one object, or confirm the folder already holds exactly these bytes. The
     * folder is asked first, so an object it holds already (a value dropped again after
     * a fetch or a reset, a Journal range dropped again) is not sent again. A damaged
     * object under the name is deleted with the hash `head` reports and created once more.
     * @param {string} key
     * @param {Uint8Array} piece
     * @returns {Promise<void>}
     */
    async function putPiece(key, piece) {
        if (await holdsAlready(key, piece)) return;
        for (let attempt = 0; ; attempt += 1) {
            try {
                await client.create(folder.token, key, piece);
                return;
            } catch (error) {
                if (isRefusal(error, "grant_quota_exceeded")) throw new CacheFolderFullError(key);
                if (!isRefusal(error, "object_exists") && !isGrantUnknownOutcomeError(error)) throw error;
            }
            const found = await settle(key, piece);
            if (found.found === "same") return;
            if (attempt >= 1) throw new CacheUploadError(key);
            if (found.found === "other") {
                try {
                    await client.delete(folder.token, key, found.sha256);
                } catch (error) {
                    if (!isRefusal(error, "object_not_found")) throw new CacheUploadError(key);
                }
            }
        }
    }

    return {
        /**
         * Upload one item under its hash, chunked when it is over 4 MiB.
         * @param {Uint8Array} bytes
         * @returns {Promise<{ sha256: string, bytes: number }>}
         */
        async put(bytes) {
            const sha256 = sha256Hex(bytes);
            for (const chunk of piecesOf(bytes.length)) {
                const start = chunk === undefined ? 0 : chunk * CACHE_CHUNK_BYTES;
                const end = chunk === undefined ? bytes.length : Math.min(bytes.length, start + CACHE_CHUNK_BYTES);
                await putPiece(keyOf(sha256, chunk), bytes.subarray(start, end));
            }
            return { sha256, bytes: bytes.length };
        },
        /**
         * Read one item back, checked against its size and hash.
         * @param {string} sha256
         * @param {number} size
         * @returns {Promise<Uint8Array>}
         */
        async get(sha256, size) {
            return await readCacheItem(client, folder.root, folder.device, sha256, size);
        },
        /**
         * Every key of the folder, with the item hash it names (`undefined` for a key
         * that is not a cache object name).
         * @returns {Promise<Array<{ key: string, sha256: string | undefined }>>}
         */
        async list() {
            const keys = await listAll(client, folder.token, layout.cacheScope(folder.root, folder.device));
            return keys.map((key) => ({ key, sha256: layout.cacheObjectOfKey(folder.root, folder.device, key)?.hash }));
        },
        /**
         * Delete one key with the hash `head` reports for it, so a damaged object is
         * deleted too. `gone` when it was already absent; `changed` when its bytes
         * changed between the two calls.
         * @param {string} key
         * @returns {Promise<'deleted' | 'gone' | 'changed'>}
         */
        async remove(key) {
            try {
                const meta = await client.head(key);
                await client.delete(folder.token, key, meta.sha256);
                return "deleted";
            } catch (error) {
                if (isRefusal(error, "object_not_found")) return "gone";
                if (isRefusal(error, "content_mismatch")) return "changed";
                throw error;
            }
        },
        /**
         * Every key one item is stored under.
         * @param {string} sha256
         * @param {number} size
         * @returns {Array<string>}
         */
        keysOf(sha256, size) {
            return piecesOf(size).map((chunk) => keyOf(sha256, chunk));
        },
    };
}

/** @typedef {ReturnType<typeof makeCacheFolder>} CacheFolder */

module.exports = {
    CACHE_CHUNK_BYTES,
    isCacheFolderFullError,
    isCacheObjectDamagedError,
    isCacheObjectMissingError,
    isCacheUnreachableError,
    isCacheUploadError,
    makeCacheFolder,
    readCacheItem,
};
