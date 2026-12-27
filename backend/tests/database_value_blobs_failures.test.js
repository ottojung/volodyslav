/**
 * A write of a browser database that the store refuses leaves the count and the index of
 * which blob each row names, in memory, as they are on disk
 * (`docs/specs/skrynia-local-storage-limit.md`, "Counting bytes", "Where the bytes live
 * locally", "Which blob each row names"). The cases come from the test round of Dec 27.
 */

const crypto = require("crypto");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { measureStoredBytes } = require("../src/generators/incremental_graph/database/stored_bytes_recount");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubDatetime, stubLogger } = require("./stubs");

jest.setTimeout(60000);

async function openBrowserDatabase() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const db = await getRootDatabase(capabilities);
    await db.setGlobalVersion(db.getVersion());
    return { capabilities, db };
}

/** A computed value whose stored JSON is about 10 KiB. @param {string} mark */
function bigValue(mark) {
    return { type: "entry_description", description: mark.repeat(10 * 1024) };
}

/** @param {unknown} value */
function blobKeyOf(value) {
    return "!blobs!" + crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

const ID = "1-aaaaaaaaa";

/** Every raw row of the database, as text. */
async function rawRows(db) {
    /** @type {Map<string, string>} */
    const rows = new Map();
    for await (const [key, value] of db.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) rows.set(key, value);
    return rows;
}

/** The count in memory matches a full read within its drift bound, and its blob bytes exactly. */
async function expectCountMatches(db) {
    const usage = db.storedBytesUsage();
    const measured = await measureStoredBytes(db.db);
    expect(usage.blobBytes).toBe(measured.blobBytes);
    expect(usage.storedBytes).toBeGreaterThanOrEqual(measured.bytes);
    expect(usage.storedBytes - measured.bytes).toBeLessThanOrEqual(usage.driftBytes);
}

/** The index in memory, as row key to hash, and how many rows name each hash. */
function indexInMemory(db) {
    const state = db.browserStorage().counting.state;
    return { stubs: new Map(state.stubs), refs: new Map(state.blobRefs) };
}

/** Make the store refuse every batch while `refuse()` says so. */
function refuseBatches(level, refuse) {
    const prototype = Object.getPrototypeOf(level);
    level._batch = async function (...args) {
        if (refuse()) throw new Error("simulated failure");
        return await prototype._batch.apply(this, args);
    };
    return () => { delete level._batch; };
}

describe("a refused write of a browser database", () => {
    test("after a range clear leaves the count as it is on disk", async () => {
        const { db } = await openBrowserDatabase();
        try {
            const value = bigValue("d");
            await db.db.batch([db.syncStagingStorage().values.putOp(ID, value)]);
            const level = db.db;
            const prototype = Object.getPrototypeOf(level);
            let cleared = false;
            level._clear = async function (...args) {
                const out = await prototype._clear.apply(this, args);
                cleared = true;
                return out;
            };
            const restore = refuseBatches(level, () => cleared);
            await expect(db.clearSyncStaging()).rejects.toThrow("simulated failure");
            restore();
            delete level._clear;
            const rows = await rawRows(db);
            // The blob delete after the clear was refused: the blob is on disk, and counted.
            expect(rows.has(blobKeyOf(value))).toBe(true);
            await expectCountMatches(db);
            expect(rows.has("!storage!recount")).toBe(true);
            // The full cleanup deletes the blob nothing names now, and the count follows.
            expect((await db.collectUnusedBlobs()).removedBlobs).toBe(1);
            await expectCountMatches(db);
        } finally {
            await db.close();
        }
    });

    test("of one put or delete outside a batch is taken back in memory", async () => {
        const { db } = await openBrowserDatabase();
        try {
            const first = bigValue("e");
            const second = bigValue("f");
            const options = { keyEncoding: "utf8", valueEncoding: "utf8" };
            const rowKey = "!x!!values!" + ID;
            await db.db.put(rowKey, JSON.stringify(first), options);
            const usage = db.storedBytesUsage();
            const index = indexInMemory(db);
            let refusing = true;
            const restore = refuseBatches(db.db, () => refusing);
            await expect(db.db.put(rowKey, JSON.stringify(second), options)).rejects.toThrow("simulated failure");
            await expect(db.db.del(rowKey, { keyEncoding: "utf8" })).rejects.toThrow("simulated failure");
            refusing = false;
            restore();
            expect(indexInMemory(db)).toEqual(index);
            expect(db.storedBytesUsage().blobBytes).toBe(usage.blobBytes);
            await expectCountMatches(db);
            // The row still names its blob, so a later delete of another name keeps it.
            await db.copyReplicaKeys("x", "y", ["!values!" + ID]);
            await db.db.del("!y!!values!" + ID, { keyEncoding: "utf8" });
            expect(await db.getSchemaStorage().values.get(ID)).toEqual(first);
            expect((await rawRows(db)).has(blobKeyOf(first))).toBe(true);
        } finally {
            await db.close();
        }
    });
});
