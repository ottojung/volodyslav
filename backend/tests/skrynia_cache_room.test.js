/**
 * The room check's measure of the largest device folder, and what else it counts
 * (`docs/specs/skrynia-grants-and-devices.md`, "Limits").
 */

const skrynia = require("../src/skrynia");
const { largestDeviceFolder } = require("../src/skrynia/device_folder_size");
const { makeSkryniaWorld } = require("./skrynia_helpers");

const AUTHOR = "testwriter";

/** @typedef {Awaited<ReturnType<typeof makeSkryniaWorld>>} World */
/** @typedef {ReturnType<typeof skrynia.parseDeviceName>} DeviceName */

/** @param {number} size @param {number} seed */
function bytesOf(size, seed) {
    return new Uint8Array(size).map((_, i) => (i * 7 + seed) % 251);
}

/**
 * A device folder with a state naming one page of two segments and one sealed segment,
 * and one object the state does not name.
 * @param {World} world
 * @param {DeviceName} device
 */
async function publishFolder(world, device) {
    const { root } = world.install;
    const token = world.install.app.ownerToken;
    const put = async (/** @type {Uint8Array} */ bytes) => {
        const sha = skrynia.sha256Hex(bytes);
        await world.client.create(token, skrynia.objectKey(root, device, sha), bytes);
        return sha;
    };
    const segments = [bytesOf(3000, 1), bytesOf(5000, 2), bytesOf(7000, 3)];
    const refs = [];
    for (const [i, bytes] of segments.entries()) {
        refs.push({ sha: await put(bytes), start: String(i * 10 + 1), end: String(i * 10 + 10), bytes: bytes.length });
    }
    const pageBytes = skrynia.encodePage(AUTHOR, refs.slice(0, 2));
    const pageSha = await put(pageBytes);
    await put(bytesOf(9000, 4));
    const state = skrynia.serializeDeviceState({
        format: 1, device: device.name, counter: 1, previous: null, fingerprint: AUTHOR, databaseVersion: "1",
        graphScheme: "{}", writerState: "{}", lastNodeIndex: 0,
        authors: { [AUTHOR]: { end: "30", endSha: "c".repeat(64), pages: [{ sha: pageSha, start: "1", end: "20" }], sealed: [refs[2]], tail: [] } },
    });
    await world.client.create(token, skrynia.stateKey(root, device), state);
}

/** What the folder holds, measured by a `head` of every object. @param {World} world */
async function headedFolder(world) {
    const keys = await skrynia.listAll(world.client, world.install.app.ownerToken, world.install.root.text + "/d/*");
    let bytes = 0;
    for (const key of keys) bytes += (await world.client.head(key)).bytes + 512;
    return { bytes, objects: keys.length };
}

describe("the room check", () => {
    test("measures a device folder from its newest state, asking only what it does not name", async () => {
        const world = await makeSkryniaWorld();
        const made = await world.invite("server", { browser: false });
        await publishFolder(world, made.device);
        const expected = await headedFolder(world);
        const heads = jest.spyOn(world.client, "head");
        const measured = await largestDeviceFolder(world.client, world.install.app.ownerToken, world.install.root);
        expect(measured).toEqual(expected);
        expect(heads).toHaveBeenCalledTimes(1);
        heads.mockRestore();
    });

    test("a folder whose state does not parse is measured by a head of every object", async () => {
        const world = await makeSkryniaWorld();
        const made = await world.invite("server", { browser: false });
        await publishFolder(world, made.device);
        const key = skrynia.stateKey(world.install.root, made.device);
        const current = (await world.client.get(key)).value;
        await world.client.modify(world.install.app.ownerToken, key, skrynia.utf8("not a state"), skrynia.sha256Hex(current));
        const expected = await headedFolder(world);
        expect(await largestDeviceFolder(world.client, world.install.app.ownerToken, world.install.root)).toEqual(expected);
    });

    test("counts an unreadable admin object as a browser with the default cap, and a new device's five grants", async () => {
        const world = await makeSkryniaWorld();
        const owner = { ownerToken: world.install.app.ownerToken, ownerGrantId: world.install.app.issued.grantId, root: world.install.root };
        const view = await world.client.operation("inspect", { token: owner.ownerToken, id: owner.ownerGrantId });
        const used = Reflect.get(Object(Reflect.get(Object(view), "usage")), "bytes");
        const limit = Number(Reflect.get(Object(view), "maxBytes"));
        const device = skrynia.parseDeviceName("abcdefghijklmnop");
        // A cap that leaves room for exactly one more grant.
        const cap = { maxBytes: limit - used - 2048, maxObjects: 1 };
        expect(await skrynia.checkCacheRoom(world.client, owner, device, cap)).toBeUndefined();
        expect(skrynia.isCacheRoomError(await skrynia.checkCacheRoom(world.client, owner, device, cap, 5))).toBe(true);
        const smaller = { maxBytes: cap.maxBytes - skrynia.DEFAULT_CACHE_CAP.maxBytes, maxObjects: 1 };
        expect(await skrynia.checkCacheRoom(world.client, owner, device, smaller)).toBeUndefined();
        await world.client.create(owner.ownerToken, skrynia.adminKey(world.install.root, skrynia.parseDeviceName("zzzzzzzzzzzzzzzz")), skrynia.utf8("{}"));
        expect(skrynia.isCacheRoomError(await skrynia.checkCacheRoom(world.client, owner, device, smaller))).toBe(true);
    });

    test("refuses a cache folder for a device whose grants are revoked with no removed mark, and changes nothing on a live one", async () => {
        const world = await makeSkryniaWorld();
        const owner = { ownerToken: world.install.app.ownerToken, ownerGrantId: world.install.app.issued.grantId, root: world.install.root };
        const pending = { async list() { return []; }, async remember() {}, async forget() {} };
        const live = await world.invite("server", { browser: false });
        const liveAdmin = await skrynia.readDeviceAdmin(world.client, world.install.root, live.device);
        const credentials = () => world.store.snapshot().grants.get(liveAdmin.issuers.own.grantId).credentials.length;
        const before = credentials();
        expect(await skrynia.deviceGrantsRevoked(world.client, liveAdmin)).toBe(false);
        expect(credentials()).toBe(before);
        const gone = await world.invite("old laptop", { browser: false });
        const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, gone.device);
        for (const issued of Object.values(admin.issuers)) {
            await world.client.operation("revokeGrant", { token: issued.issuerToken, id: issued.grantId });
        }
        expect(await skrynia.deviceGrantsRevoked(world.client, admin)).toBe(true);
        await expect(skrynia.addCacheFolder(world.client, owner, gone.device, skrynia.DEFAULT_CACHE_CAP, pending))
            .rejects.toThrow("its grants are revoked");
        expect((await skrynia.readDeviceAdmin(world.client, world.install.root, gone.device)).cache).toBeUndefined();
    });
});
