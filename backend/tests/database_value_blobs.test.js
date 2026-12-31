/**
 * Large value rows of a browser database live in the shared `blobs` table, and the
 * database counts the bytes it stores (`docs/specs/skrynia-local-storage-limit.md`,
 * "The stub", "Where the bytes live locally", "Counting bytes", "Cleaning up").
 *
 * A browser database here is a root database whose Level capability says `browser`,
 * on Node's Level; a Node database is one whose capability says `node`.
 */

const crypto = require("crypto");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { measureStoredBytes } = require("../src/generators/incremental_graph/database/stored_bytes_recount");
const { openDatabaseAccess, tidyBeforeCounting } = require("../src/generators/incremental_graph/browser_storage");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubDatetime, stubLogger } = require("./stubs");

jest.setTimeout(60000);

/** @param {'node' | 'browser'} kind */
function capabilitiesOf(kind) {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: kind };
    return capabilities;
}

/** @param {'node' | 'browser'} kind */
async function openDatabase(kind) {
    const capabilities = capabilitiesOf(kind);
    const db = await getRootDatabase(capabilities);
    await db.setGlobalVersion(db.getVersion());
    return { capabilities, db };
}

/** A computed value whose stored JSON is about `kib` KiB. */
function bigValue(kib, mark = "a") {
    return { type: "entry_description", description: mark.repeat(kib * 1024) };
}

const ID = /** @type {any} */ ("1-aaaaaaaaa");
const OTHER = /** @type {any} */ ("2-bbbbbbbbb");

/** Every raw row of the database, as text. */
async function rawRows(db) {
    /** @type {Map<string, string>} */
    const rows = new Map();
    for await (const [key, value] of db.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) {
        rows.set(key, value);
    }
    return rows;
}

/** @param {Map<string, string>} rows */
function blobKeys(rows) {
    return [...rows.keys()].filter((key) => key.startsWith("!blobs!"));
}

/** @param {string} text */
function sha256(text) {
    return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

async function put(storage, id, value) {
    await storage.batch([storage.values.putOp(id, value)]);
}

/** The count matches a full read within its stated drift bound, and its blob bytes exactly. */
async function expectCountMatches(db) {
    const usage = db.storedBytesUsage();
    const measured = await measureStoredBytes(db.db);
    expect(usage.blobBytes).toBe(measured.blobBytes);
    expect(usage.storedBytes).toBeGreaterThanOrEqual(measured.bytes);
    expect(usage.storedBytes - measured.bytes).toBeLessThanOrEqual(usage.driftBytes);
    expect(usage.floorBytes).toBe(usage.storedBytes - usage.blobBytes);
    return { usage, measured };
}

describe("value rows of a browser database", () => {
    test("a 10 KiB value is stored as a stub and one blob, and reads back identically", async () => {
        const { db } = await openDatabase("browser");
        try {
            const value = bigValue(10);
            const storage = db.getSchemaStorage();
            await put(storage, ID, value);
            const rows = await rawRows(db);
            const text = JSON.stringify(value);
            const stub = JSON.parse(rows.get("!x!!values!" + ID));
            expect(stub).toEqual({ stub: 1, sha256: sha256(text), bytes: Buffer.byteLength(text) });
            expect(blobKeys(rows)).toEqual(["!blobs!" + sha256(text)]);
            expect(rows.get("!blobs!" + sha256(text))).toBe(text);
            expect(await storage.values.get(ID)).toEqual(value);
            const entries = [];
            for await (const entry of storage.values.entries()) entries.push(entry);
            expect(entries).toEqual([[ID, value]]);
        } finally {
            await db.close();
        }
    });

    test("a value under 4 KiB stays inline", async () => {
        const { db } = await openDatabase("browser");
        try {
            const value = { type: "entry_description", description: "small" };
            await put(db.getSchemaStorage(), ID, value);
            const rows = await rawRows(db);
            expect(rows.get("!x!!values!" + ID)).toBe(JSON.stringify(value));
            expect(blobKeys(rows)).toEqual([]);
        } finally {
            await db.close();
        }
    });

    test("both replicas share one blob after a copy, and each reads the value back", async () => {
        const { db } = await openDatabase("browser");
        try {
            const value = bigValue(10);
            await put(db.getSchemaStorage(), ID, value);
            await db.copyReplicaKeys("x", "y", ["!values!" + ID]);
            let rows = await rawRows(db);
            expect(rows.get("!y!!values!" + ID)).toBe(rows.get("!x!!values!" + ID));
            expect(blobKeys(rows)).toHaveLength(1);
            expect(await db.schemaStorageForReplica("y").values.get(ID)).toEqual(value);
            await db.copyWholeReplica("x", "y");
            rows = await rawRows(db);
            expect(rows.get("!y!!values!" + ID)).toBe(rows.get("!x!!values!" + ID));
            expect(blobKeys(rows)).toHaveLength(1);
            expect(await db.schemaStorageForReplica("y").values.get(ID)).toEqual(value);
        } finally {
            await db.close();
        }
    });

    test("a blob is deleted in the write that takes its last name away in either replica or staging", async () => {
        const { db } = await openDatabase("browser");
        try {
            const first = bigValue(10, "a");
            const second = bigValue(10, "b");
            const staged = bigValue(10, "c");
            const x = db.getSchemaStorage();
            await put(x, ID, first);
            await db.copyReplicaKeys("x", "y", ["!values!" + ID]);
            // y still names the first value, as a stub copied as a row.
            await put(x, ID, second);
            await put(db.syncStagingStorage(), OTHER, staged);
            expect(blobKeys(await rawRows(db))).toHaveLength(3);

            // y no longer names the first value; staging still names the third.
            await put(db.schemaStorageForReplica("y"), ID, { type: "entry_description", description: "small" });
            let rows = await rawRows(db);
            expect(blobKeys(rows).sort()).toEqual(["!blobs!" + sha256(JSON.stringify(second)), "!blobs!" + sha256(JSON.stringify(staged))].sort());
            expect(await x.values.get(ID)).toEqual(second);
            expect(await db.syncStagingStorage().values.get(OTHER)).toEqual(staged);

            // A range clear takes the names of the rows it removes.
            await db.clearSyncStaging();
            expect(blobKeys(await rawRows(db))).toEqual(["!blobs!" + sha256(JSON.stringify(second))]);
            await x.batch([x.values.delOp(ID)]);
            rows = await rawRows(db);
            expect(blobKeys(rows)).toEqual([]);
            expect([...rows.keys()].filter((key) => key.startsWith("!storage!stub|"))).toEqual([]);
            // The full cleanup, the safety net, finds nothing the writes missed.
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: false });
            await expectCountMatches(db);
        } finally {
            await db.close();
        }
    });

    test("a batch that names a blob again after taking its last name keeps it", async () => {
        const { db } = await openDatabase("browser");
        try {
            const value = bigValue(10, "k");
            const x = db.getSchemaStorage();
            await put(x, ID, value);
            await x.batch([x.values.delOp(ID), x.values.putOp(OTHER, value)]);
            expect(blobKeys(await rawRows(db))).toEqual(["!blobs!" + sha256(JSON.stringify(value))]);
            expect(await x.values.get(OTHER)).toEqual(value);
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: false });
        } finally {
            await db.close();
        }
    });

    test("a database written before the index existed is indexed when it opens, and then leaves no garbage", async () => {
        const { capabilities, db } = await openDatabase("browser");
        let reopened;
        try {
            const old = bigValue(10, "o");
            const kept = bigValue(10, "p");
            const x = db.getSchemaStorage();
            await put(x, ID, old);
            await put(x, OTHER, kept);
            // What an older version left: no index rows, no marker, and a blob nothing names.
            const leftover = JSON.stringify(bigValue(10, "l"));
            await db.db.put("!blobs!" + sha256(leftover), leftover, { keyEncoding: "utf8", valueEncoding: "utf8" });
            for (const key of (await rawRows(db)).keys()) {
                if (key.startsWith("!storage!stub")) await db.db.del(key, { keyEncoding: "utf8" });
            }
            await db.close();
            reopened = await getRootDatabase(capabilities);
            const rows = await rawRows(reopened);
            expect(rows.get("!storage!stubs-indexed")).toBe(String(reopened.getVersion()));
            expect([...rows.keys()].filter((key) => key.startsWith("!storage!stub|"))).toHaveLength(2);
            await put(reopened.getSchemaStorage(), ID, { type: "entry_description", description: "small" });
            expect(blobKeys(await rawRows(reopened)).sort()).toEqual(
                ["!blobs!" + sha256(JSON.stringify(kept)), "!blobs!" + sha256(leftover)].sort());
            // The leftover is the full cleanup's to delete.
            expect(await reopened.collectUnusedBlobs()).toEqual({ removedBlobs: 1, indexChanged: 0, damagedRows: [], deletesStopped: false });
            expect(blobKeys(await rawRows(reopened))).toEqual(["!blobs!" + sha256(JSON.stringify(kept))]);
            await expectCountMatches(reopened);
        } finally {
            await (reopened ?? db).close();
        }
    });

    test("a read that meets a stub whose blob went with a newer write reads the newer value", async () => {
        const { db } = await openDatabase("browser");
        try {
            const x = db.getSchemaStorage();
            const older = bigValue(10, "m");
            const newer = bigValue(10, "n");
            await put(x, ID, older);
            const blobs = db.db.sublevel("blobs", { valueEncoding: "json" });
            const prototype = Object.getPrototypeOf(blobs);
            const get = prototype.get;
            let calls = 0;
            const spy = jest.spyOn(prototype, "get").mockImplementation(async function (...args) {
                // The row is replaced between the read of the stub and the read of its blob.
                calls += 1;
                if (calls === 2) await put(x, ID, newer);
                return await get.apply(this, args);
            });
            try {
                expect(await x.values.get(ID)).toEqual(newer);
            } finally {
                spy.mockRestore();
            }
        } finally {
            await db.close();
        }
    });

    test("a batch that fails leaves neither the stub nor its blob, and the count unchanged", async () => {
        const { db } = await openDatabase("browser");
        try {
            const before = await rawRows(db);
            const usageBefore = db.storedBytesUsage();
            const level = db.db;
            const storeBatch = Object.getPrototypeOf(level)._batch;
            let failNext = true;
            level._batch = async function (...args) {
                if (failNext) {
                    failNext = false;
                    throw new Error("simulated failure");
                }
                return await storeBatch.apply(this, args);
            };
            await expect(put(db.getSchemaStorage(), ID, bigValue(10))).rejects.toThrow();
            delete level._batch;
            const after = await rawRows(db);
            expect(after.has("!x!!values!" + ID)).toBe(false);
            expect(blobKeys(after)).toEqual([]);
            const withoutCount = (rows) => [...rows].filter(([key]) => !key.startsWith("!storage!"));
            expect(withoutCount(after)).toEqual(withoutCount(before));
            expect(db.storedBytesUsage()).toEqual(usageBefore);
            // The count is marked for a recount, which the next open does.
            expect(after.has("!storage!recount")).toBe(true);
        } finally {
            await db.close();
        }
    });

    test("a stub whose blob is missing reads as MissingDataError", async () => {
        const { isMissingDataError } = require("../src/generators/incremental_graph/database");
        const { db } = await openDatabase("browser");
        try {
            const value = bigValue(10);
            await put(db.getSchemaStorage(), ID, value);
            await db.db.del("!blobs!" + sha256(JSON.stringify(value)), { keyEncoding: "utf8" });
            const error = await db.getSchemaStorage().values.get(ID).catch((e) => e);
            expect(isMissingDataError(error)).toBe(true);
            expect(error.item).toBe("value");
        } finally {
            await db.close();
        }
    });

    test("droppedStub names a stub whose blob is missing, and nothing else", async () => {
        const { db } = await openDatabase("browser");
        try {
            const value = bigValue(10);
            const values = db.getSchemaStorage().values;
            await put(db.getSchemaStorage(), ID, value);
            await put(db.getSchemaStorage(), OTHER, { type: "entry_description", description: "small" });
            expect(await values.droppedStub(ID)).toBeUndefined();
            expect(await values.droppedStub(OTHER)).toBeUndefined();
            await db.db.del("!blobs!" + sha256(JSON.stringify(value)), { keyEncoding: "utf8" });
            const stub = await values.droppedStub(ID);
            expect(stub?.sha256).toBe(sha256(JSON.stringify(value)));
            expect(stub?.bytes).toBe(Buffer.byteLength(JSON.stringify(value)));
            expect(await values.droppedStub(OTHER)).toBeUndefined();
            expect(await values.droppedStub(/** @type {any} */ ("3-ccccccccc"))).toBeUndefined();
        } finally {
            await db.close();
        }
    });

    test("a Node database never has a dropped row", async () => {
        const { db } = await openDatabase("node");
        try {
            await put(db.getSchemaStorage(), ID, bigValue(10));
            expect(await db.getSchemaStorage().values.droppedStub(ID)).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});

describe("the graph over a browser database", () => {
    test("a pulled large value is stored as a stub and read back whole, also after reopening", async () => {
        const { createIncrementalGraph } = require("../src/generators/incremental_graph");
        const capabilities = capabilitiesOf("browser");
        const value = bigValue(10, "g");
        let computed = 0;
        const nodeDefs = [
            {
                output: "big", inputs: [],
                computor: async () => { computed += 1; return value; },
                isDeterministic: false, hasSideEffects: false,
            },
            {
                output: "length", inputs: ["big"],
                computor: async ([big]) => ({ type: "entry_description", description: String(big.description.length) }),
                isDeterministic: true, hasSideEffects: false,
            },
        ];
        let db = await getRootDatabase(capabilities);
        try {
            let graph = await createIncrementalGraph(capabilities, db, nodeDefs);
            expect(await graph.pull("big")).toEqual(value);
            expect((await graph.pull("length")).description).toBe(String(10 * 1024));
            const rows = await rawRows(db);
            const stubs = [...rows].filter(([key, text]) => key.startsWith("!x!!values!") && text.startsWith('{"stub":1,'));
            expect(stubs).toHaveLength(1);
            expect(rows.get("!blobs!" + sha256(JSON.stringify(value)))).toBe(JSON.stringify(value));
            await expectCountMatches(db);
            await db.close();
            db = await getRootDatabase(capabilities);
            graph = await createIncrementalGraph(capabilities, db, nodeDefs);
            expect(await graph.pull("big")).toEqual(value);
            expect(computed).toBe(1);
        } finally {
            await db.close();
        }
    });
});

describe("the stored-byte count of a browser database", () => {
    test("matches a full count after writes, overwrites, deletes, copies, clears and cleanup", async () => {
        const { capabilities, db } = await openDatabase("browser");
        let reopened;
        try {
            const x = db.getSchemaStorage();
            for (let i = 0; i < 20; i += 1) {
                const id = /** @type {any} */ (`${i + 1}-cccccccc${i % 10}`);
                await x.batch([
                    x.values.putOp(id, i % 3 === 0 ? bigValue(5 + i, String(i % 7)) : { type: "entry_description", description: "v" + i }),
                    x.freshness.putOp(id, "up-to-date"),
                ]);
            }
            await put(x, ID, bigValue(12));
            await put(x, ID, bigValue(6, "z"));
            await put(x, ID, bigValue(6, "z"));
            await x.batch([x.values.delOp(/** @type {any} */ ("4-cccccccc3"))]);
            await db._rawPut("!x!!global!big", "q".repeat(3000));
            await db._rawPut("!x!!global!big", "r".repeat(1500));
            await db.copyReplicaKeys("x", "y", ["!values!" + ID, "!values!1-cccccccc0"]);
            await db.copyWholeReplica("x", "y");
            await put(db.syncStagingStorage(), OTHER, bigValue(9, "s"));
            await db.clearSyncStaging();
            await db.clearReplicaStorage("y");
            await db.collectUnusedBlobs();
            await expectCountMatches(db);

            // The count persists, and an open reads it rather than recounting.
            const usage = db.storedBytesUsage();
            await db.close();
            reopened = await getRootDatabase(capabilities);
            expect(reopened.storedBytesUsage()).toEqual(usage);
            await expectCountMatches(reopened);
        } finally {
            await (reopened ?? db).close();
        }
    });

    test("an open with the recount marker counts every row again", async () => {
        const { capabilities, db } = await openDatabase("browser");
        let reopened;
        try {
            const x = db.getSchemaStorage();
            await put(x, ID, bigValue(10));
            await put(x, ID, { type: "entry_description", description: "small" });
            await db.db.put("!storage!recount", "true", { keyEncoding: "utf8", valueEncoding: "utf8" });
            await db.close();
            reopened = await getRootDatabase(capabilities);
            const usage = reopened.storedBytesUsage();
            const measured = await measureStoredBytes(reopened.db);
            expect(usage.storedBytes).toBe(measured.bytes);
            expect(usage.blobBytes).toBe(measured.blobBytes);
            expect(usage.driftBytes).toBe(0);
            expect((await rawRows(reopened)).has("!storage!recount")).toBe(false);
        } finally {
            await (reopened ?? db).close();
        }
    });

    test("a count is redone before a decision only when its drift could change it, and before a report also when it is a noticeable share", async () => {
        const { capabilities, db } = await openDatabase("browser");
        try {
            const x = db.getSchemaStorage();
            for (let i = 0; i < 40; i += 1) await put(x, ID, { type: "entry_description", description: "small " + String(i) });
            const drifted = db.storedBytesUsage();
            expect(drifted.driftBytes).toBeGreaterThan(20 * 1024);
            const access = openDatabaseAccess(capabilities, db);
            const decision = (/** @type {number} */ limit) => ({ thresholds: [limit], floorShown: false });
            // Far under the limit, however large a share of it the drift is, nothing is recounted.
            await tidyBeforeCounting(capabilities, access, 1000 * 1000, decision(1000 * 1000));
            expect(db.storedBytesUsage().driftBytes).toBe(drifted.driftBytes);
            // Past the limit with what is stored perhaps under it: recounted.
            const limit = Math.max(1, drifted.storedBytes - Math.floor(drifted.driftBytes / 2));
            await tidyBeforeCounting(capabilities, access, limit, decision(limit));
            const recounted = db.storedBytesUsage();
            expect(recounted.driftBytes).toBe(0);
            expect(recounted.storedBytes).toBe((await measureStoredBytes(db.db)).bytes);
            expect(recounted.storedBytes).toBeLessThanOrEqual(drifted.storedBytes);
            for (let i = 0; i < 40; i += 1) await put(x, ID, { type: "entry_description", description: "again " + String(i) });
            const report = { thresholds: [1000 * 1000 * 1000 * 1000], floorShown: true };
            // The report's floor: under a large limit the drift is no noticeable share.
            await tidyBeforeCounting(capabilities, access, 1000 * 1000 * 1000 * 1000, report);
            expect(db.storedBytesUsage().driftBytes).toBeGreaterThan(20 * 1024);
            await tidyBeforeCounting(capabilities, access, 1000 * 1000, { thresholds: [1000 * 1000], floorShown: true });
            expect(db.storedBytesUsage().driftBytes).toBe(0);
        } finally {
            await db.close();
        }
    });
});

describe("a Node database", () => {
    test("stores every row inline, writes no count and installs no write path", async () => {
        const node = await openDatabase("node");
        const browser = await openDatabase("browser");
        try {
            expect(node.db.storedBytesUsage()).toBeUndefined();
            expect(Object.prototype.hasOwnProperty.call(node.db.db, "batch")).toBe(false);
            for (const { db } of [node, browser]) {
                const x = db.getSchemaStorage();
                await put(x, ID, bigValue(10));
                await x.batch([x.values.putOp(OTHER, { type: "entry_description", description: "small" }), x.freshness.putOp(OTHER, "up-to-date")]);
                await db.copyReplicaKeys("x", "y", ["!values!" + ID]);
                await db.copyWholeReplica("x", "y");
                expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: false });
            }
            const nodeRows = await rawRows(node.db);
            expect(nodeRows.get("!x!!values!" + ID)).toBe(JSON.stringify(bigValue(10)));
            expect(nodeRows.get("!y!!values!" + ID)).toBe(JSON.stringify(bigValue(10)));
            expect([...nodeRows.keys()].filter((key) => key.startsWith("!blobs!") || key.startsWith("!storage!"))).toEqual([]);

            // The browser database holds the same rows once each stub is read as its blob.
            const browserRows = await rawRows(browser.db);
            /** @type {Map<string, string>} */
            const resolved = new Map();
            for (const [key, value] of browserRows) {
                if (key.startsWith("!blobs!") || key.startsWith("!storage!")) continue;
                const stub = value.startsWith('{"stub":1,') ? JSON.parse(value) : undefined;
                resolved.set(key, stub === undefined ? value : browserRows.get("!blobs!" + stub.sha256));
            }
            const comparable = (rows) => [...rows].filter(([key]) => key.startsWith("!x!!values!") || key.startsWith("!y!!values!") || key.startsWith("!x!!freshness!"));
            expect(comparable(resolved)).toEqual(comparable(nodeRows));
        } finally {
            await node.db.close();
            await browser.db.close();
        }
    });
});
