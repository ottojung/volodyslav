/**
 * The cache folder client: items named by their hash, chunks over 4 MiB, uploads whose
 * outcome is settled by `head`, reads checked against the hash, and deletes with the
 * hash `head` reports (`docs/specs/skrynia-local-storage-limit.md`, "The cache folder",
 * "Dropping: upload first, then drop", "Cleaning up").
 */

const skrynia = require("../src/skrynia");
const { makeSkryniaWorld } = require("./skrynia_helpers");

/**
 * A world with one browser device and a cache folder client on its own token.
 * @param {import('../src/skrynia/memory_store').FaultInjector} [faults]
 * @param {{ maxBytes: number, maxObjects: number }} [cap] - A cache cap given by "Add cache folder".
 */
async function browserFolder(faults, cap) {
    let inject = faults;
    const world = await makeSkryniaWorld({ faults: (request) => (inject === undefined ? undefined : inject(request)) });
    const made = await world.invite("laptop", { browser: cap === undefined });
    if (cap !== undefined) {
        const owner = { ownerToken: world.install.app.ownerToken, ownerGrantId: world.install.app.issued.grantId, root: world.install.root };
        const pending = { list: async () => [], remember: async () => undefined, forget: async () => undefined };
        await skrynia.addCacheFolder(world.client, owner, made.device, cap, pending);
    }
    const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, made.device);
    const user = await world.client.operation("issueToken", { token: admin.cache?.issuerToken, id: admin.cache?.grantId });
    const token = String(Reflect.get(Object(user), "userToken"));
    const folder = skrynia.makeCacheFolder(world.client, { root: world.install.root, device: made.device, token });
    return {
        world, device: made.device, folder,
        /** @param {import('../src/skrynia/memory_store').FaultInjector | undefined} next */
        setFaults(next) { inject = next; },
    };
}

/** @param {number} size @param {number} seed */
function bytesOf(size, seed) {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) out[i] = (i * 31 + seed) % 251;
    return out;
}

describe("the cache folder client", () => {
    test("an item is stored under its hash and read back checked", async () => {
        const { world, device, folder } = await browserFolder();
        const item = bytesOf(6000, 1);
        const put = await folder.put(item);
        expect(put.sha256).toBe(skrynia.sha256Hex(item));
        expect(world.store.keys()).toContain(skrynia.cacheObjectKey(world.install.root, device, put.sha256, undefined));
        expect(skrynia.sha256Hex(await folder.get(put.sha256, item.length))).toBe(put.sha256);
    });

    test("an item over 4 MiB is cut into 4 MiB chunks that its hash and size name", async () => {
        const { world, device, folder } = await browserFolder();
        const item = bytesOf(9 * 1024 * 1024, 2);
        const put = await folder.put(item);
        const keys = folder.keysOf(put.sha256, item.length);
        expect(keys).toEqual([0, 1, 2].map((i) => skrynia.cacheObjectKey(world.install.root, device, put.sha256, i)));
        expect(world.store.peek(keys[0] ?? "")?.length).toBe(4 * 1024 * 1024);
        expect(world.store.peek(keys[2] ?? "")?.length).toBe(1024 * 1024);
        expect(skrynia.sha256Hex(await folder.get(put.sha256, item.length))).toBe(put.sha256);
        const listed = await folder.list();
        expect(listed.map((entry) => entry.sha256)).toEqual([put.sha256, put.sha256, put.sha256]);
    });

    test("an existing object with the same bytes is reused, and its bytes are not sent again", async () => {
        const { world, folder, setFaults } = await browserFolder();
        const item = bytesOf(9 * 1024 * 1024, 3);
        await folder.put(item);
        let creates = 0;
        setFaults(({ op }) => { if (op === "create") creates += 1; return undefined; });
        const before = world.store.requestCount();
        await folder.put(item);
        // One head for each of its three chunks, no create, and no second object.
        expect(world.store.requestCount() - before).toBe(3);
        expect(creates).toBe(0);
        expect((await folder.list()).length).toBe(3);
    });

    test("an unknown create outcome is settled by head, whether the create committed or not", async () => {
        const { folder, setFaults } = await browserFolder();
        let lose = 1;
        setFaults(({ op }) => (op === "create" && lose-- > 0 ? "lose-reply-after-commit" : undefined));
        const committed = bytesOf(5000, 4);
        await folder.put(committed);
        expect(skrynia.sha256Hex(await folder.get(skrynia.sha256Hex(committed), committed.length))).toBe(skrynia.sha256Hex(committed));
        lose = 1;
        setFaults(({ op }) => (op === "create" && lose-- > 0 ? "lose-reply-before-commit" : undefined));
        const lost = bytesOf(5000, 5);
        await folder.put(lost);
        expect(skrynia.sha256Hex(await folder.get(skrynia.sha256Hex(lost), lost.length))).toBe(skrynia.sha256Hex(lost));
    });

    test("an upload whose outcome head cannot settle either stops with CacheUnreachableError", async () => {
        const { folder, setFaults } = await browserFolder();
        setFaults(({ op }) => (op === "create" || op === "head" ? "lose-reply-before-commit" : undefined));
        let thrown;
        try {
            await folder.put(bytesOf(5000, 6));
        } catch (error) {
            thrown = error;
        }
        expect(skrynia.isCacheUnreachableError(thrown)).toBe(true);
    });

    test("a folder that does not answer is sent no bytes: the head before the create stops the upload", async () => {
        const { folder, setFaults } = await browserFolder();
        const item = bytesOf(60000, 9);
        await folder.put(item);
        let creates = 0;
        setFaults(({ op, key }) => {
            if (op === "create") creates += 1;
            return key !== undefined && key.includes("/c/") ? "lose-reply-before-commit" : undefined;
        });
        let thrown;
        try {
            await folder.put(item);
        } catch (error) {
            thrown = error;
        }
        expect(skrynia.isCacheUnreachableError(thrown)).toBe(true);
        expect(creates).toBe(0);
    });

    test("a damaged object is reported on read and replaced by the next upload", async () => {
        const { world, device, folder } = await browserFolder();
        const item = bytesOf(5000, 7);
        const sha = skrynia.sha256Hex(item);
        world.store.poke(skrynia.cacheObjectKey(world.install.root, device, sha, undefined), "damaged");
        let thrown;
        try {
            await folder.get(sha, item.length);
        } catch (error) {
            thrown = error;
        }
        expect(skrynia.isCacheObjectDamagedError(thrown)).toBe(true);
        await folder.put(item);
        expect(skrynia.sha256Hex(await folder.get(sha, item.length))).toBe(sha);
    });

    test("a missing object is reported as missing", async () => {
        const { folder } = await browserFolder();
        let thrown;
        try {
            await folder.get("ab".repeat(32), 5000);
        } catch (error) {
            thrown = error;
        }
        expect(skrynia.isCacheObjectMissingError(thrown)).toBe(true);
    });

    test("remove deletes with the hash head reports, so a damaged object goes too", async () => {
        const { world, device, folder } = await browserFolder();
        const key = skrynia.cacheObjectKey(world.install.root, device, "cd".repeat(32), undefined);
        world.store.poke(key, "does not hash to its name");
        expect(await folder.remove(key)).toBe("deleted");
        expect(await folder.remove(key)).toBe("gone");
        expect(world.store.peek(key)).toBeUndefined();
    });

    test("a full cache folder is reported as such", async () => {
        const { folder } = await browserFolder(undefined, { maxBytes: 20000, maxObjects: 100 });
        let thrown;
        try {
            for (let i = 0; i < 10; i += 1) await folder.put(bytesOf(5000, 100 + i));
        } catch (error) {
            thrown = error;
        }
        expect(skrynia.isCacheFolderFullError(thrown)).toBe(true);
        expect((await folder.list()).length).toBe(3);
    });
});
