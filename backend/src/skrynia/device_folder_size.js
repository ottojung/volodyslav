/**
 * How many bytes and objects each device folder `R/d/<device>/` holds, as the grant
 * service charges them, for the room check (`cache_grant.js`).
 *
 * Every folder is listed once. A folder's newest state names every segment it covers,
 * each with its size, and the pages that name the older ones, so the state and its pages
 * are read (one `get` each) and every object they name is counted from them. Only an
 * object they do not name, such as a big record's chunks and manifest or an object an
 * older state left, is asked for its size with a `head`. A folder whose state or pages
 * cannot be read is measured by a `head` of every object, so the measure never counts
 * less than the folder holds.
 */

const { listAll } = require("./client");
const { isRefusal } = require("./errors");
const layout = require("./layout");
const { parseDeviceState } = require("./state_codec");
const { decodePage } = require("./segments");

/** @typedef {import('./client').GrantClient} GrantClient */
/** @typedef {import('./layout').Root} Root */
/** @typedef {{ bytes: number, objects: number }} FolderSize */

/** What the grant service charges per object beyond its bytes. */
const OBJECT_OVERHEAD_BYTES = 512;

/**
 * The bytes of the objects a folder's newest state names, by key, the state's own included.
 * @param {GrantClient} client
 * @param {Root} root
 * @param {string} deviceName
 * @returns {Promise<Map<string, number>>}
 */
async function namedSizes(client, root, deviceName) {
    const device = layout.parseDeviceName(deviceName);
    const stateKey = layout.stateKey(root, device);
    const stateBytes = (await client.get(stateKey)).value;
    const state = parseDeviceState(stateBytes);
    /** @type {Map<string, number>} */
    const sizes = new Map([[stateKey, stateBytes.length]]);
    for (const [author, coverage] of Object.entries(state.authors)) {
        for (const segment of [...coverage.sealed, ...coverage.tail]) sizes.set(layout.objectKey(root, device, segment.sha), segment.bytes);
        for (const page of coverage.pages) {
            const pageKey = layout.objectKey(root, device, page.sha);
            const pageBytes = (await client.get(pageKey)).value;
            sizes.set(pageKey, pageBytes.length);
            for (const segment of decodePage(pageBytes, { sha: page.sha, author, start: page.start, end: page.end })) {
                sizes.set(layout.objectKey(root, device, segment.sha), segment.bytes);
            }
        }
    }
    return sizes;
}

/**
 * The size of one object, or `undefined` when it is gone.
 * @param {GrantClient} client
 * @param {string} key
 * @returns {Promise<number | undefined>}
 */
async function headBytes(client, key) {
    try {
        return (await client.head(key)).bytes;
    } catch (error) {
        if (isRefusal(error, "object_not_found")) return undefined;
        throw error;
    }
}

/**
 * The size of one device folder, from the keys listed in it.
 * @param {GrantClient} client
 * @param {Root} root
 * @param {string} deviceName
 * @param {ReadonlyArray<string>} keys
 * @returns {Promise<FolderSize>}
 */
async function folderSize(client, root, deviceName, keys) {
    // A state or page that cannot be read (or a name that is no device's) leaves every
    // object to its `head`; an error the grant service keeps giving comes back there.
    /** @type {Map<string, number>} */
    const named = await namedSizes(client, root, deviceName).catch(() => new Map());
    let bytes = 0;
    let objects = 0;
    for (const key of keys) {
        const size = named.get(key) ?? await headBytes(client, key);
        if (size === undefined) continue;
        bytes += size + OBJECT_OVERHEAD_BYTES;
        objects += 1;
    }
    return { bytes, objects };
}

/**
 * The bytes and objects of the largest device folder, as the grant service charges
 * them: the margin the room check keeps for one more full copy of it after a migration.
 * @param {GrantClient} client
 * @param {string} ownerToken
 * @param {Root} root
 * @returns {Promise<FolderSize>}
 */
async function largestDeviceFolder(client, ownerToken, root) {
    /** @type {Map<string, Array<string>>} */
    const byDevice = new Map();
    const prefix = root.text + "/d/";
    for (const key of await listAll(client, ownerToken, layout.deviceFoldersScope(root))) {
        const device = key.slice(prefix.length).split("/")[0] ?? "";
        const keys = byDevice.get(device) ?? [];
        keys.push(key);
        byDevice.set(device, keys);
    }
    let largest = { bytes: 0, objects: 0 };
    for (const [device, keys] of byDevice) {
        const size = await folderSize(client, root, device, keys);
        largest = { bytes: Math.max(largest.bytes, size.bytes), objects: Math.max(largest.objects, size.objects) };
    }
    return largest;
}

module.exports = {
    OBJECT_OVERHEAD_BYTES,
    largestDeviceFolder,
};
