/**
 * Large values of a browser database dropped to its cache folder on vau.place and
 * brought back (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first,
 * then drop", "Fetching without holding the graph lock", "Cleaning up", "When things go
 * wrong"), and the browser taking up its cache folder grant
 * (`docs/specs/skrynia-grants-and-devices.md`).
 *
 * Every host here is a browser database (its Level capability says `browser`) on an
 * in-memory grant service, joined through an invitation link.
 */

const { getRootDatabase, isMissingDataError } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, skryniaSync, valueCache } = require("../src/generators/incremental_graph");
const { makeJournalOccurrenceKeyOfCanonical } = require("../src/generators/incremental_graph/journal_store");
const valueBlobRows = require("../src/generators/incremental_graph/database/value_blob_rows");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

const OPTIONS = skryniaSyncOptions();

/** A value whose stored JSON is about `kib` KiB. */
function bigValue(kib, mark) {
    return { type: "entry_description", description: mark.repeat(kib * 1024) };
}

const NODE_DEFS = [
    {
        output: "big(x)", inputs: [],
        computor: async (_i, _o, b) => bigValue(10, String(b[0])),
        isDeterministic: false, hasSideEffects: false,
    },
];

/** @param {'browser' | 'node'} kind */
function hostCapabilities(kind) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: kind };
    return capabilities;
}

/**
 * @param {*} world
 * @param {'browser' | 'node'} [kind]
 */
async function makeHost(world, kind = "browser") {
    const capabilities = hostCapabilities(kind);
    const { device } = await joinHost(capabilities, world, "host");
    return { capabilities, device, world };
}

/**
 * @template T
 * @param {*} host
 * @param {(db: *) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @param {*} host @param {string} arg */
async function compute(host, arg) {
    await withDb(host, async (db) => (await createIncrementalGraph(host.capabilities, db, NODE_DEFS)).pull("big", [arg]));
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

/** The hash of the blob that holds `value`'s row. */
async function blobOf(host, value) {
    return await withDb(host, async (db) => {
        const storage = db.browserStorage();
        for (const sha of (await storage.namedValueBlobs()).keys()) {
            const text = await storage.readLocalBlob(sha);
            if (text !== undefined && JSON.stringify(JSON.parse(text)) === JSON.stringify(value)) return sha;
        }
        throw new Error("no blob holds the value");
    });
}

/** What every row naming the blob reads as: its value, or the error it throws. */
async function readRows(host, sha) {
    return await withDb(host, async (db) => {
        const rows = await db.browserStorage().valueRowsNamingBlob(sha);
        const out = [];
        for (const row of rows) {
            out.push(await db.schemaStorageForReplica(row.namespace).values.get(row.identifier).catch((error) => error));
        }
        return out;
    });
}

/** @param {*} host */
async function blobBytes(host) {
    return await withDb(host, async (db) => db.storedBytesUsage().blobBytes);
}

/** @param {*} host */
async function transportSettings(host) {
    const store = await skryniaSync.openTransportStore(host.capabilities);
    try { return await store.readSettings(); } finally { await store.close(); }
}

/** @param {*} host @param {string} sha */
function cacheKey(host, sha) {
    return skrynia.cacheObjectKey(host.world.install.root, host.device, sha, undefined);
}

/** A browser that computed `big(a)`, synchronized and so took up its cache folder. */
async function syncedBrowser(options) {
    const world = await makeSkryniaWorld(options);
    const host = await makeHost(world);
    await compute(host, "a");
    await sync(host);
    return { world, host, sha: await blobOf(host, bigValue(10, "a")) };
}

describe("the cache folder of a browser", () => {
    test("a browser issues itself one cache token per grant id; a Node install issues none", async () => {
        const world = await makeSkryniaWorld();
        const host = await makeHost(world);
        await compute(host, "a");
        await sync(host);
        const first = await transportSettings(host);
        expect(first?.cache).toBeDefined();
        await sync(host);
        const second = await transportSettings(host);
        expect(second?.cache).toEqual(first?.cache);
        const view = await world.client.operation("inspect", { token: second?.cache?.token, id: second?.cache?.grantId });
        expect(view).toMatchObject({ userCount: 1 });

        const node = await makeHost(world, "node");
        await compute(node, "n");
        await sync(node);
        expect((await transportSettings(node))?.cache).toBeUndefined();
        expect((await skrynia.readDeviceAdmin(world.client, world.install.root, node.device)).cache).toBeUndefined();
    });

    test("a dropped value reads as MissingDataError, and comes back whole when fetched", async () => {
        const { world, host, sha } = await syncedBrowser();
        const before = await blobBytes(host);
        const text = await withDb(host, async (db) => await db.browserStorage().readLocalBlob(sha));
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        expect(world.store.peek(cacheKey(host, sha))).toBeDefined();
        const dropped = await readRows(host, sha);
        expect(dropped.length).toBeGreaterThan(0);
        for (const error of dropped) {
            expect(isMissingDataError(error)).toBe(true);
            expect(error.sha256).toBe(sha);
        }
        expect(before - await blobBytes(host)).toBe(Buffer.byteLength("!blobs!" + sha) + Buffer.byteLength(text));
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("fetched");
        for (const value of await readRows(host, sha)) expect(value).toEqual(bigValue(10, "a"));
        expect(await blobBytes(host)).toBe(before);
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("present");
        // Dropping it again reuses the object already in the cache folder.
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
    });

    test("a dropped value's error carries its size, and a fetch given it scans no value rows", async () => {
        const { host, sha } = await syncedBrowser();
        const text = await withDb(host, async (db) => await db.browserStorage().readLocalBlob(sha));
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        const [error] = await readRows(host, sha);
        expect(isMissingDataError(error)).toBe(true);
        expect(error.bytes).toBe(Buffer.byteLength(text));
        const scans = jest.spyOn(valueBlobRows, "valueRowsNamingBlob");
        try {
            expect(await withDb(host, (db) => valueCache.fetchBlobInto(host.capabilities, db, sha, error.bytes))).toBe("fetched");
            expect(scans).not.toHaveBeenCalled();
        } finally {
            scans.mockRestore();
        }
        for (const value of await readRows(host, sha)) expect(value).toEqual(bigValue(10, "a"));
    });

    test("a value not yet published, or named by a staged row, is refused for dropping", async () => {
        const { host } = await syncedBrowser();
        await compute(host, "b");
        const unsynced = await blobOf(host, bigValue(10, "b"));
        const refusal = await valueCache.dropBlob(host.capabilities, unsynced, NO_MERGE_RULES);
        expect(refusal).toMatchObject({ status: "refused" });
        expect(refusal.reason).toContain("not published yet");
        await sync(host);
        await withDb(host, async (db) => {
            const staging = db.syncStagingStorage();
            await staging.batch([staging.values.putOp("9-zzzzzzzzz", bigValue(10, "b"))]);
        });
        const staged = await valueCache.dropBlob(host.capabilities, unsynced, NO_MERGE_RULES);
        expect(staged.reason).toContain("staging");
        await withDb(host, async (db) => { await db.clearSyncStaging(); });
        expect(await valueCache.dropBlob(host.capabilities, unsynced, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        // A merge rule on the node refuses it too.
        await valueCache.fetchBlob(host.capabilities, unsynced);
        const merged = await valueCache.dropBlob(host.capabilities, unsynced, valueCache.keptLocalOf(() => ({}), []));
        expect(merged.reason).toContain("merge rule");
    });

    test("an upload whose outcome cannot be settled drops nothing; the next pass reuses what arrived", async () => {
        let fault = false;
        let heads = 0;
        const { world, host, sha } = await syncedBrowser({
            faults: ({ op, key }) => {
                if (!fault || key === undefined || !key.includes("/c/")) return undefined;
                if (op === "create") return "lose-reply-after-commit";
                // The head before the create answers (a head with no answer sends no
                // body); the one that would settle the create does not.
                if (op === "head") return heads++ === 0 ? undefined : "lose-reply-before-commit";
                return undefined;
            },
        });
        fault = true;
        const error = await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES).catch((e) => e);
        expect(skrynia.isCacheUnreachableError(error)).toBe(true);
        // The object arrived, and the value is still stored locally: nothing is lost.
        expect(world.store.peek(cacheKey(host, sha))).toBeDefined();
        for (const value of await readRows(host, sha)) expect(value).toEqual(bigValue(10, "a"));
        fault = false;
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
    });

    test("cleanup keeps what stubs in x, y and staging name and what is pinned, and deletes the rest", async () => {
        const { world, host, sha } = await syncedBrowser();
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        const inY = bigValue(10, "y");
        const staged = bigValue(10, "s");
        await withDb(host, async (db) => {
            const y = db.schemaStorageForReplica(db.otherReplicaName());
            await y.batch([y.values.putOp("8-yyyyyyyyy", inY)]);
            const staging = db.syncStagingStorage();
            await staging.batch([staging.values.putOp("9-zzzzzzzzz", staged)]);
        });
        const shaY = await blobOf(host, inY);
        const shaStaged = await blobOf(host, staged);
        const pinned = "ef".repeat(32);
        const garbage = "ab".repeat(32);
        for (const name of [shaY, shaStaged, pinned]) world.store.poke(cacheKey(host, name), "uploaded " + name);
        world.store.poke(cacheKey(host, garbage), "damaged, does not hash to its name");
        world.store.poke(skrynia.cacheObjectKey(world.install.root, host.device, garbage, 1), "a garbage chunk");
        const release = valueCache.pinCacheItem(pinned);
        const first = await valueCache.cleanUpCacheFolder(host.capabilities);
        expect(first).toEqual({ kept: 4, deleted: 2, changed: 0 });
        for (const name of [sha, shaY, shaStaged, pinned]) expect(world.store.peek(cacheKey(host, name))).toBeDefined();
        expect(world.store.peek(cacheKey(host, garbage))).toBeUndefined();
        release();
        expect(await valueCache.cleanUpCacheFolder(host.capabilities)).toEqual({ kept: 3, deleted: 1, changed: 0 });
        expect(world.store.peek(cacheKey(host, pinned))).toBeUndefined();
        // The dropped value still comes back.
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("fetched");
    });

    test("cleanup deletes nothing when no database can be read to say what is in use", async () => {
        const { world, host, sha } = await syncedBrowser();
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        const garbage = "ab".repeat(32);
        world.store.poke(cacheKey(host, garbage), "garbage");
        const noDatabase = async () => undefined;
        expect(await valueCache.cleanUpCacheFolder(host.capabilities, noDatabase)).toEqual({ kept: 0, deleted: 0, changed: 0 });
        expect(world.store.peek(cacheKey(host, sha))).toBeDefined();
        expect(world.store.peek(cacheKey(host, garbage))).toBeDefined();
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("fetched");
    });

    test("a missing or damaged cache object is rebuilt from the local value record, byte for byte", async () => {
        const { world, host, sha } = await syncedBrowser();
        const text = await withDb(host, async (db) => await db.browserStorage().readLocalBlob(sha));
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        world.store.drop(cacheKey(host, sha));
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("rebuilt");
        expect(await withDb(host, async (db) => await db.browserStorage().readLocalBlob(sha))).toBe(text);
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        world.store.poke(cacheKey(host, sha), "damaged");
        expect(await valueCache.fetchBlob(host.capabilities, sha)).toBe("rebuilt");
        for (const value of await readRows(host, sha)) expect(value).toEqual(bigValue(10, "a"));
    });

    test("an item with no cache object and no local record is reported as lost", async () => {
        const { world, host, sha } = await syncedBrowser();
        expect(await valueCache.dropBlob(host.capabilities, sha, NO_MERGE_RULES)).toEqual({ status: "dropped" });
        world.store.drop(cacheKey(host, sha));
        await withDb(host, async (db) => {
            for (const row of await db.browserStorage().valueRowsNamingBlob(sha)) {
                const nodeKey = (await db.loadIdentifierLookupForReplica(row.namespace)).idToKey.get(row.identifier);
                await db._rawDel("!" + row.namespace + "!!journal!" + String(makeJournalOccurrenceKeyOfCanonical(String(nodeKey))));
            }
        });
        const error = await valueCache.fetchBlob(host.capabilities, sha).catch((e) => e);
        expect(valueCache.isCacheItemLostError(error)).toBe(true);
        expect(error.message).toBe(valueCache.LOST_ITEM_MESSAGE);
        const store = await skryniaSync.openTransportStore(host.capabilities);
        try { expect(await valueCache.lostItems(store)).toEqual([sha]); } finally { await store.close(); }
    });
});
