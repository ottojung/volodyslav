/**
 * Every key Volodyslav uses in the grant store (`docs/specs/skrynia-store-layout.md`).
 *
 * ```
 * R = vy/<64 lowercase hex>                      one secret root per installation
 * R/dev/<device>                                 device registration (create once)
 * R/d/<device>/state                             the device's published state (CAS)
 * R/d/<device>/s/<sha256>                        immutable segment or page
 * R/a/<YYYY-MM>/<DD>/<eventId>/<name>/m          media manifest
 * R/a/<YYYY-MM>/<DD>/<eventId>/<name>/c<i>       media chunk i
 * R/jobs/<job>                                   job lease (CAS)
 * R/admin/<device>                               issuer tokens of that device's grants
 * R/c/<device>/<sha256>                          a browser's cache object, up to 4 MiB
 * R/c/<device>/<sha256>.<i>                      chunk i of a larger cache object
 * vy-join/<sha256(k)>                            encrypted invitation
 * ```
 *
 * Every prefix used as a scope ends with `/` before `*`, because a raw prefix scope
 * `a/b*` would also cover `a/bc`.
 */

const { sha256Hex, utf8 } = require("./bytes");

class InvalidLayoutValueError extends Error {
    /**
     * @param {string} what
     * @param {string} value
     */
    constructor(what, value) {
        super(`invalid ${what}: ${JSON.stringify(value)}`);
        this.name = "InvalidLayoutValueError";
        this.what = what;
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidLayoutValueError}
 */
function isInvalidLayoutValueError(object) {
    return object instanceof InvalidLayoutValueError;
}

/**
 * The properties that this class carries are:
 * - `text` is `vy/` followed by exactly 64 lowercase hex digits.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through `parseRoot(text)`, which checks the
 *   pattern before constructing it.
 */
class RootClass {
    /** @type {string} */
    text;

    /** @type {undefined} */
    __brand;

    /** @param {string} text */
    constructor(text) {
        this.text = text;
    }
}

/** @typedef {RootClass} Root */

/**
 * @param {string} text
 * @returns {Root}
 */
function parseRoot(text) {
    if (!/^vy\/[0-9a-f]{64}$/.test(text)) {
        throw new InvalidLayoutValueError("root", text);
    }
    return new RootClass(text);
}

/**
 * @param {unknown} object
 * @returns {object is Root}
 */
function isRoot(object) {
    return object instanceof RootClass;
}

/**
 * The properties that this class carries are:
 * - `name` is exactly 16 lowercase ASCII letters, so it is a valid key segment.
 *
 * The proof of those properties is guaranteed by:
 * - This class can only be introduced through `parseDeviceName(name)`, which checks
 *   the pattern before constructing it.
 */
class DeviceNameClass {
    /** @type {string} */
    name;

    /** @type {undefined} */
    __brand;

    /** @param {string} name */
    constructor(name) {
        this.name = name;
    }
}

/** @typedef {DeviceNameClass} DeviceName */

/**
 * @param {string} name
 * @returns {DeviceName}
 */
function parseDeviceName(name) {
    if (!/^[a-z]{16}$/.test(name)) {
        throw new InvalidLayoutValueError("device name", name);
    }
    return new DeviceNameClass(name);
}

/**
 * @param {unknown} object
 * @returns {object is DeviceName}
 */
function isDeviceName(object) {
    return object instanceof DeviceNameClass;
}

/**
 * @param {string} hash
 * @returns {string}
 */
function requireHash(hash) {
    if (!/^[0-9a-f]{64}$/.test(hash)) {
        throw new InvalidLayoutValueError("sha256", hash);
    }
    return hash;
}

/** @param {Root} root @param {DeviceName} device */
function registrationKey(root, device) { return root.text + "/dev/" + device.name; }
/** @param {Root} root */
function registrationsScope(root) { return root.text + "/dev/*"; }
/** @param {Root} root @param {DeviceName} device */
function stateKey(root, device) { return root.text + "/d/" + device.name + "/state"; }
/** @param {Root} root @param {DeviceName} device @param {string} hash */
function objectKey(root, device, hash) { return root.text + "/d/" + device.name + "/s/" + requireHash(hash); }
/** @param {Root} root @param {DeviceName} device */
function deviceFolderScope(root, device) { return root.text + "/d/" + device.name + "/*"; }
/** @param {Root} root */
function deviceFoldersScope(root) { return root.text + "/d/*"; }
/** @param {Root} root @param {DeviceName} device */
function adminKey(root, device) { return root.text + "/admin/" + device.name; }
/** @param {Root} root */
function adminScope(root) { return root.text + "/admin/*"; }
/** @param {Root} root */
function mediaScope(root) { return root.text + "/a/*"; }
/** @param {Root} root */
function jobsScope(root) { return root.text + "/jobs/*"; }
/** @param {Root} root */
function rootScope(root) { return root.text + "/*"; }
/** @param {Root} root @param {DeviceName} device */
function cacheScope(root, device) { return root.text + "/c/" + device.name + "/*"; }

/**
 * The key of one cache object: the item of hash `hash`, or its chunk `chunk` when the
 * item is cut into chunks (`docs/specs/skrynia-local-storage-limit.md`, "The cache folder").
 * @param {Root} root
 * @param {DeviceName} device
 * @param {string} hash
 * @param {number | undefined} chunk
 * @returns {string}
 */
function cacheObjectKey(root, device, hash, chunk) {
    const name = root.text + "/c/" + device.name + "/" + requireHash(hash);
    if (chunk === undefined) return name;
    if (!Number.isSafeInteger(chunk) || chunk < 0) {
        throw new InvalidLayoutValueError("cache chunk", String(chunk));
    }
    return name + "." + String(chunk);
}

/**
 * The item hash and chunk a key of this device's cache folder names, or `undefined` for
 * a key that is not a cache object name.
 * @param {Root} root
 * @param {DeviceName} device
 * @param {string} key
 * @returns {{ hash: string, chunk: number | undefined } | undefined}
 */
function cacheObjectOfKey(root, device, key) {
    const prefix = root.text + "/c/" + device.name + "/";
    if (!key.startsWith(prefix)) return undefined;
    const match = /^([0-9a-f]{64})(?:\.(0|[1-9][0-9]{0,8}))?$/.exec(key.slice(prefix.length));
    if (match === null) return undefined;
    const hash = match[1];
    if (hash === undefined) return undefined;
    return { hash, chunk: match[2] === undefined ? undefined : Number(match[2]) };
}

/**
 * @param {Root} root
 * @param {string} job
 * @returns {string}
 */
function leaseKey(root, job) {
    if (!/^[a-z0-9-]{1,64}$/.test(job)) {
        throw new InvalidLayoutValueError("job name", job);
    }
    return root.text + "/jobs/" + job;
}

/**
 * The device name a registration key names, or `undefined` for any other key.
 * @param {Root} root
 * @param {string} key
 * @returns {DeviceName | undefined}
 */
function deviceOfRegistrationKey(root, key) {
    const prefix = root.text + "/dev/";
    if (!key.startsWith(prefix)) return undefined;
    const name = key.slice(prefix.length);
    return /^[a-z]{16}$/.test(name) ? new DeviceNameClass(name) : undefined;
}

const INVITATIONS_SCOPE = "vy-join/*";

/**
 * The key of the invitation that the link secret `k` opens.
 * @param {Uint8Array} secret
 * @returns {string}
 */
function invitationKey(secret) {
    return "vy-join/" + sha256Hex(secret);
}

/**
 * The key segment a media file is stored under: its name when it fits the key grammar
 * and 80 bytes, otherwise `h` + 32 hex of its SHA-256, plus its extension when that
 * fits (`docs/specs/skrynia-media.md`). The manifest keeps the true name.
 * @param {string} filename
 * @returns {string}
 */
function mediaNameSegment(filename) {
    if (utf8(filename).length <= 80 && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(filename)) {
        return filename;
    }
    const hashed = "h" + sha256Hex(utf8(filename)).slice(0, 32);
    const dot = filename.lastIndexOf(".");
    const extension = dot < 0 ? "" : filename.slice(dot);
    return /^\.[A-Za-z0-9]{1,10}$/.test(extension) ? hashed + extension : hashed;
}

/**
 * @param {Root} root
 * @param {{ month: string, day: string, eventId: string, filename: string }} media
 * @returns {string} - The folder holding the manifest `m` and chunks `c<i>`.
 */
function mediaFolder(root, media) {
    if (!/^[0-9]{4}-[0-9]{2}$/.test(media.month) || !/^[0-9]{2}$/.test(media.day) ||
        !/^[A-Za-z0-9_-]+$/.test(media.eventId)) {
        throw new InvalidLayoutValueError("media location", `${media.month}/${media.day}/${media.eventId}`);
    }
    const folder = root.text + "/a/" + media.month + "/" + media.day + "/" + media.eventId + "/" +
        mediaNameSegment(media.filename);
    if (utf8(folder).length + 5 > 255) {
        throw new InvalidLayoutValueError("media key length", folder);
    }
    return folder;
}

module.exports = {
    INVITATIONS_SCOPE,
    adminKey,
    adminScope,
    cacheObjectKey,
    cacheObjectOfKey,
    cacheScope,
    deviceFolderScope,
    deviceFoldersScope,
    deviceOfRegistrationKey,
    invitationKey,
    isDeviceName,
    isInvalidLayoutValueError,
    isRoot,
    jobsScope,
    leaseKey,
    mediaFolder,
    mediaNameSegment,
    mediaScope,
    objectKey,
    parseDeviceName,
    parseRoot,
    registrationKey,
    registrationsScope,
    rootScope,
    stateKey,
};
