/**
 * The cache folder grant `G_cache` of a browser device, on an in-memory grant service
 * (`docs/specs/skrynia-grants-and-devices.md`, "Limits", "Browsers that joined before
 * the cache folder", "Restoring a device", "Disconnecting a device").
 */

const skrynia = require("../src/skrynia");
const { makeSkryniaWorld } = require("./skrynia_helpers");

/** @param {Awaited<ReturnType<typeof makeSkryniaWorld>>} world */
function ownerAccess(world) {
    return { ownerToken: world.install.app.ownerToken, ownerGrantId: world.install.app.issued.grantId, root: world.install.root };
}

/** A user token on a device's cache grant, as the browser issues it itself. */
async function cacheToken(world, device) {
    const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, device);
    if (admin.cache === undefined) throw new Error("no cache grant");
    const user = await world.client.operation("issueToken", { token: admin.cache.issuerToken, id: admin.cache.grantId });
    return { admin, token: String(Reflect.get(Object(user), "userToken")) };
}

/** A pending-grant store held in memory. */
function memoryPending() {
    const grants = new Map();
    return {
        grants,
        async list() { return [...grants.values()]; },
        async remember(grant) { grants.set(grant.grantId, grant); },
        async forget(grantId) { grants.delete(grantId); },
    };
}

describe("the cache folder grant", () => {
    test("a browser's link gets G_cache with its own scope, operations and cap; a computer's gets none", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        const computer = await world.invite("server", { browser: false });
        expect(browser.cacheRefused).toBeUndefined();
        const { admin, token } = await cacheToken(world, browser.device);
        expect(admin.cache).toMatchObject({ maxBytes: 1024 * 1024 * 1024, maxObjects: 100000 });
        const view = await world.client.operation("inspect", { token, id: admin.cache?.grantId });
        expect(view).toMatchObject({
            locations: skrynia.cacheScope(world.install.root, browser.device),
            operations: ["create", "delete", "list"],
            maxBytes: 1024 * 1024 * 1024, maxObjects: 100000,
            userCount: 1,
        });
        expect((await skrynia.readDeviceAdmin(world.client, world.install.root, computer.device)).cache).toBeUndefined();
        // The cache token writes its own folder only.
        const key = skrynia.cacheObjectKey(world.install.root, computer.device, "ab".repeat(32), undefined);
        await expect(world.client.create(token, key, skrynia.utf8("x"))).rejects.toThrow("location_not_authorized");
    });

    test("the admin object reads with five roles alone, and with the cache entry and marks", async () => {
        const world = await makeSkryniaWorld();
        const plain = await world.invite("server", { browser: false });
        const browser = await world.invite("laptop", { browser: true });
        const five = await skrynia.readDeviceAdmin(world.client, world.install.root, plain.device);
        expect(Object.keys(five.issuers).sort()).toEqual(["jobs", "media", "own", "read", "reg"]);
        expect(five).toMatchObject({ cache: undefined, replaces: undefined, removed: false, emptied: false });
        const six = await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device);
        expect(six.cache?.grantId).toEqual(expect.any(String));
        const text = JSON.parse(skrynia.fromUtf8(skrynia.serializeDeviceAdmin({
            ...six, replaces: { grantId: "g", issuerToken: "t" }, removed: true,
        })));
        const parsed = skrynia.parseDeviceAdmin(skrynia.utf8(JSON.stringify(text)));
        expect(parsed).toMatchObject({ cache: six.cache, replaces: { grantId: "g", issuerToken: "t" }, removed: true, emptied: false });
    });

    test("the room check refuses a cap G_app cannot hold, and the browser joins without a cache folder", async () => {
        const world = await makeSkryniaWorld();
        const small = await skrynia.setupInstallation(world.client, world.store.rootUserToken, {
            maxBytes: 1024 * 1024 * 1024, maxObjects: 1000000,
        });
        const owner = { ...world.owner, root: small.root, ownerToken: small.app.ownerToken, ownerGrantId: small.app.issued.grantId, inviteToken: small.invite.token };
        const made = await skrynia.inviteDevice(world.client, owner, {
            appUrl: "https://vau.place/a/volodyslav/", label: "laptop", expires: "2999-01-01T00:00:00.000Z", browser: true,
        });
        expect(skrynia.isCacheRoomError(made.cacheRefused)).toBe(true);
        expect(made.cacheRefused?.message).toContain("1073741824 bytes");
        expect((await skrynia.readDeviceAdmin(world.client, small.root, made.device)).cache).toBeUndefined();
        const pending = memoryPending();
        const added = await skrynia.addCacheFolder(world.client,
            { ownerToken: owner.ownerToken, ownerGrantId: owner.ownerGrantId, root: small.root },
            made.device, { maxBytes: 1024 * 1024, maxObjects: 100 }, pending);
        expect(skrynia.isCacheRoomError(added)).toBe(false);
        expect(pending.grants.size).toBe(0);
    });

    test("the room check of the caps as they are finds caps that no longer fit, naming the browsers", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        await world.invite("server", { browser: false });
        expect(await skrynia.cacheRoomShortfall(world.client, ownerAccess(world))).toBeUndefined();
        // As if two owner devices had each given a cap at the same moment: G_app holds less than every cap needs.
        const client = {
            ...world.client,
            operation: async (/** @type {string} */ op, /** @type {Record<string, unknown>} */ fields) => {
                const result = await world.client.operation(op, fields);
                return op === "inspect" ? { ...Object(result), maxBytes: 1024 * 1024 * 1024 } : result;
            },
        };
        const shortfall = await skrynia.cacheRoomShortfall(client, ownerAccess(world));
        expect(shortfall).toMatchObject({ limit: { bytes: 1024 * 1024 * 1024 } });
        expect(shortfall?.cached).toContain(browser.device.name);
        expect(shortfall?.needed.bytes).toBeGreaterThan(1024 * 1024 * 1024);
    });

    test("a room check that cannot reach vau.place makes no grant at all", async () => {
        const world = await makeSkryniaWorld();
        const before = world.store.snapshot().grants.size;
        world.store.setFaults(({ op }) => op === "list" ? "lose-reply-before-commit" : undefined);
        await expect(world.invite("laptop", { browser: true })).rejects.toThrow();
        world.store.setFaults(undefined);
        expect(world.store.snapshot().grants.size).toBe(before);
    });

    test("when G_cache cannot be delegated, the browser joins without a cache folder", async () => {
        const world = await makeSkryniaWorld();
        let delegates = 0;
        world.store.setFaults(({ op }) => {
            if (op !== "delegate") return undefined;
            delegates += 1;
            return delegates === 6 ? "lose-reply-before-commit" : undefined;
        });
        const made = await world.invite("laptop", { browser: true });
        world.store.setFaults(undefined);
        expect(made.cacheRefused?.message).toContain("could not be made");
        const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, made.device);
        expect(admin.cache).toBeUndefined();
        expect(Object.keys(admin.issuers).sort()).toEqual(["jobs", "media", "own", "read", "reg"]);
        const added = await skrynia.addCacheFolder(world.client, ownerAccess(world), made.device, skrynia.DEFAULT_CACHE_CAP, memoryPending());
        expect(skrynia.isCacheRoomError(added)).toBe(false);
    });

    test("adding a cache folder to a device that has one keeps it, and leftover grants are revoked", async () => {
        const world = await makeSkryniaWorld();
        const plain = await world.invite("old laptop", { browser: false });
        const owner = ownerAccess(world);
        const pending = memoryPending();
        const first = await skrynia.addCacheFolder(world.client, owner, plain.device, skrynia.DEFAULT_CACHE_CAP, pending);
        const again = await skrynia.addCacheFolder(world.client, owner, plain.device, skrynia.DEFAULT_CACHE_CAP, pending);
        expect(again).toEqual(first);
        // A grant delegated by an interrupted run is revoked the next time.
        const left = await world.client.operation("delegate", {
            token: owner.ownerToken, locations: skrynia.cacheScope(owner.root, plain.device),
            operations: ["create"], maxBytes: 10, maxObjects: 1,
        });
        const leftover = { device: plain.device.name, grantId: String(Reflect.get(Object(left), "id")), issuerToken: String(Reflect.get(Object(left), "issuerToken")) };
        await pending.remember(leftover);
        const other = await world.invite("other", { browser: false });
        await skrynia.addCacheFolder(world.client, owner, other.device, skrynia.DEFAULT_CACHE_CAP, pending);
        expect(pending.grants.size).toBe(0);
        await expect(world.client.operation("issueToken", { token: leftover.issuerToken, id: leftover.grantId }))
            .rejects.toThrow("grant_not_found");
    });

    test("disconnecting a device keeps its grants and cache folder, and reconnecting clears the mark", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        const { token } = await cacheToken(world, browser.device);
        const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: browser.device, token });
        await folder.put(new Uint8Array(5000).fill(1));
        await skrynia.markDeviceRemoved(world.client, ownerAccess(world), browser.device);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device)).toMatchObject({ removed: true, emptied: false });
        // An owner device's sweep leaves a disconnected device alone.
        await skrynia.finishRemovedDevices(world.client, ownerAccess(world), new Set());
        await folder.put(new Uint8Array(5000).fill(2));
        expect(await skrynia.listAll(world.client, world.install.app.ownerToken, skrynia.cacheScope(world.install.root, browser.device))).toHaveLength(2);
        expect(await skrynia.reconnectDevice(world.client, ownerAccess(world), browser.device)).toBe("reconnected");
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device)).toMatchObject({ removed: false, emptied: false });
    });

    test("a reconnect whose cache cap no longer fits leaves the device disconnected", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        await skrynia.markDeviceRemoved(world.client, ownerAccess(world), browser.device);
        const client = {
            ...world.client,
            operation: async (/** @type {string} */ op, /** @type {Record<string, unknown>} */ fields) => {
                const result = await world.client.operation(op, fields);
                return op === "inspect" ? { ...Object(result), maxBytes: 1024 * 1024 * 1024 } : result;
            },
        };
        expect(skrynia.isCacheRoomError(await skrynia.reconnectDevice(client, ownerAccess(world), browser.device))).toBe(true);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device)).toMatchObject({ removed: true });
    });

    test("emptying a cache folder deletes only that folder's objects, whatever list answers", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        const other = await world.invite("phone", { browser: true });
        const { token } = await cacheToken(world, browser.device);
        const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: browser.device, token });
        await folder.put(new Uint8Array(5000).fill(1));
        const foreign = [
            skrynia.cacheObjectKey(world.install.root, other.device, "ab".repeat(32), undefined),
            world.install.root.text + "/c/" + browser.device.name + "-x/" + "ab".repeat(32),
        ];
        for (const key of foreign) world.store.poke(key, "not this folder's");
        const client = {
            ...world.client,
            list: async (/** @type {string} */ t, /** @type {string} */ locations, /** @type {string | undefined} */ after) => {
                const page = await world.client.list(t, locations, after);
                return { keys: [...page.keys, ...foreign], next: page.next };
            },
        };
        const emptied = await skrynia.emptyCacheFolder(client, ownerAccess(world), browser.device);
        expect(emptied).toEqual({ deleted: 1, left: 0 });
        for (const key of foreign) expect(world.store.peek(key)).toBeDefined();
        expect(await skrynia.listAll(world.client, world.install.app.ownerToken, skrynia.cacheScope(world.install.root, browser.device))).toEqual([]);
    });

    test("an interrupted restore of a device a later device continues is finished by an owner device's sweep", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        const { token } = await cacheToken(world, browser.device);
        const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: browser.device, token });
        await folder.put(new Uint8Array(5000).fill(1));
        await skrynia.markDeviceRemoved(world.client, ownerAccess(world), browser.device);
        expect(await skrynia.finishRemovedDevices(world.client, ownerAccess(world), new Set([browser.device.name]))).toEqual([]);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device)).toMatchObject({ removed: true, emptied: true });
        await expect(folder.put(new Uint8Array(5000).fill(2))).rejects.toThrow();
        expect(await folder.list().catch(() => "refused")).toBe("refused");
        expect(await skrynia.reconnectDevice(world.client, ownerAccess(world), browser.device)).toBe("revoked");
    });

    test("a restore revokes the old device's cache grant whole and empties its cache folder", async () => {
        const world = await makeSkryniaWorld();
        const old = await world.invite("laptop", { browser: true });
        const { admin, token } = await cacheToken(world, old.device);
        const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: old.device, token });
        await folder.put(new Uint8Array(5000).fill(1));
        const restored = await world.invite("laptop again", { browser: true, restoreFrom: old.device });
        // The old installation can neither use its token nor issue itself a new one.
        await expect(folder.put(new Uint8Array(5000).fill(2))).rejects.toThrow();
        await expect(world.client.operation("issueToken", { token: admin.cache?.issuerToken, id: admin.cache?.grantId }))
            .rejects.toThrow("grant_not_found");
        expect(await skrynia.listAll(world.client, world.install.app.ownerToken, skrynia.cacheScope(world.install.root, old.device))).toEqual([]);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, old.device)).toMatchObject({ removed: true, emptied: true });
        expect((await skrynia.readDeviceAdmin(world.client, world.install.root, restored.device)).cache).toBeDefined();
    });

    test("a restore stopped after the old device was marked and frozen is made again", async () => {
        const world = await makeSkryniaWorld();
        const old = await world.invite("laptop", { browser: true });
        // The connection drops at the new device's first grant, after the old one is frozen.
        world.store.setFaults(({ op }) => op === "delegate" ? "lose-reply-before-commit" : undefined);
        await expect(world.invite("laptop again", { browser: true, restoreFrom: old.device })).rejects.toThrow();
        world.store.setFaults(undefined);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, old.device)).toMatchObject({ removed: true });
        // Frozen, it can't be reconnected, and an owner device's sweep may finish it in between.
        expect(await skrynia.reconnectDevice(world.client, ownerAccess(world), old.device)).toBe("revoked");
        await skrynia.finishRemovedDevices(world.client, ownerAccess(world), new Set());
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, old.device)).toMatchObject({ removed: true, emptied: true });
        const restored = await world.invite("laptop again", { browser: true, restoreFrom: old.device });
        expect(restored.link).toEqual(expect.any(String));
        expect((await skrynia.readDeviceAdmin(world.client, world.install.root, restored.device)).cache).toBeDefined();
    });

    test("a device whose grants an older build revoked, with no mark, is disconnected and can't be reconnected", async () => {
        const world = await makeSkryniaWorld();
        const browser = await world.invite("laptop", { browser: true });
        const { admin } = await cacheToken(world, browser.device);
        for (const role of ["own", "reg", "media", "jobs", "read"]) {
            await world.client.operation("revokeGrant", { token: admin.issuers[role].issuerToken, id: admin.issuers[role].grantId });
        }
        expect(await skrynia.deviceGrantsRevoked(world.client, admin)).toBe(true);
        const { token } = await cacheToken(world, browser.device);
        const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: browser.device, token });
        await folder.put(new Uint8Array(5000).fill(1));
        await skrynia.markDeviceRemoved(world.client, ownerAccess(world), browser.device);
        expect(await skrynia.reconnectDevice(world.client, ownerAccess(world), browser.device)).toBe("revoked");
        // The sweep finishes taking its access away: its live cache grant goes, and its cache folder is emptied.
        await skrynia.finishRemovedDevices(world.client, ownerAccess(world), new Set());
        await expect(folder.put(new Uint8Array(5000).fill(2))).rejects.toThrow();
        expect(await skrynia.listAll(world.client, world.install.app.ownerToken, skrynia.cacheScope(world.install.root, browser.device))).toEqual([]);
        expect(await skrynia.readDeviceAdmin(world.client, world.install.root, browser.device)).toMatchObject({ removed: true, emptied: true });
    });

    test("a device cannot make a restore link for itself", async () => {
        const world = await makeSkryniaWorld();
        const before = world.store.snapshot().grants.size;
        await expect(world.invite("again", { restoreFrom: world.owner.device })).rejects.toThrow("cannot restore itself");
        expect(world.store.snapshot().grants.size).toBe(before);
    });
});
