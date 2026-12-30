/**
 * The index of which blob each `values` row of a browser database names is checked
 * against the rows whenever the count is loaded, so a wrong index never deletes a blob a
 * row still names (`docs/specs/skrynia-local-storage-limit.md`, "Where the bytes live
 * locally", "Which blob each row names"). The cases come from the test round of Dec 27.
 */

const crypto = require("crypto");
const path = require("path");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph/database");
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
const INDEX_ROW_OF_Y = "!storage!stub|%21y%21%21values%21" + ID;

/** Every raw row of the database, as text. */
async function rawRows(db) {
    /** @type {Map<string, string>} */
    const rows = new Map();
    for await (const [key, value] of db.db.iterator({ keyEncoding: "utf8", valueEncoding: "utf8" })) rows.set(key, value);
    return rows;
}

/** @param {Map<string, string>} rows */
function blobKeys(rows) {
    return [...rows.keys()].filter((key) => key.startsWith("!blobs!")).sort();
}

/** The index rows, as the row key each names, against the stub rows. */
async function expectIndexMatchesRows(db) {
    const rows = await rawRows(db);
    const index = new Map();
    const stubs = new Map();
    for (const [key, value] of rows) {
        if (key.startsWith("!storage!stub|")) index.set(key.slice("!storage!stub|".length).replace(/%21/g, "!").replace(/%25/g, "%"), value);
        else if (/^!(x|y|sync_staging)!!values!/.test(key) && value.startsWith("{\"stub\":1,")) stubs.set(key, JSON.parse(value).sha256);
    }
    expect(index).toEqual(stubs);
    const usage = db.storedBytesUsage();
    const measured = await measureStoredBytes(db.db);
    expect(usage.blobBytes).toBe(measured.blobBytes);
}

describe("the stub index of a browser database", () => {
    test("is mended at the next open when a row of it is lost, so a clear keeps a blob a row still names", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("a");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyWholeReplica("x", "y");
        await first.db.del(INDEX_ROW_OF_Y, { keyEncoding: "utf8" });
        await first.close();
        const db = await getRootDatabase(capabilities);
        try {
            await expectIndexMatchesRows(db);
            await db.clearReplicaStorage("y");
            expect(await db.getSchemaStorage().values.get(ID)).toEqual(value);
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(value)]);
            await expectIndexMatchesRows(db);
        } finally {
            await db.close();
        }
    });

    test("is mended at the next open when it misses a copied row, so an overwrite keeps the copy's blob", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("b");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyReplicaKeys("x", "y", ["!values!" + ID]);
        await first.db.del(INDEX_ROW_OF_Y, { keyEncoding: "utf8" });
        await first.close();
        const db = await getRootDatabase(capabilities);
        try {
            await db.db.batch([db.getSchemaStorage().values.putOp(ID, bigValue("c"))]);
            expect(await db.schemaStorageForReplica("y").values.get(ID)).toEqual(value);
            await expectIndexMatchesRows(db);
        } finally {
            await db.close();
        }
    });

    test("is mended at the next open after an older build wrote a stub row without its index row", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("o");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        const location = first.db.location;
        const stub = (await rawRows(first)).get("!x!!values!" + ID);
        // An index that matched the rows when it opened was left as it was, unmarked.
        expect((await rawRows(first)).has("!storage!stubs-indexed")).toBe(false);
        await first.close();
        // An older build knows no index: it writes the stub row as it is. The Level
        // capability opens the store with no hook.
        const older = capabilities.levelDatabase.initialize(location);
        await older.open();
        await older.put("!y!!values!" + ID, stub, { keyEncoding: "utf8", valueEncoding: "utf8" });
        await older.close();
        const db = await getRootDatabase(capabilities);
        try {
            await db.db.batch([db.getSchemaStorage().values.putOp(ID, bigValue("p"))]);
            expect(await db.schemaStorageForReplica("y").values.get(ID)).toEqual(value);
            await expectIndexMatchesRows(db);
        } finally {
            await db.close();
        }
    });

    test("deletes no blob while a row looks like a stub and is none, and logs it as a bug", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("d");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyReplicaKeys("x", "y", ["!values!" + ID]);
        const location = first.db.location;
        const stub = String((await rawRows(first)).get("!x!!values!" + ID));
        await first.close();
        // The row of `x` loses its end, so it names no blob as far as a parser can tell.
        const raw = capabilities.levelDatabase.initialize(location);
        await raw.open();
        await raw.put("!x!!values!" + ID, stub.slice(0, 40), { keyEncoding: "utf8", valueEncoding: "utf8" });
        await raw.close();
        const db = await getRootDatabase(capabilities);
        try {
            expect(capabilities.logger.logError).toHaveBeenCalledWith(
                { rows: ["!x!!values!" + ID], deletesStopped: true }, expect.stringContaining("(a bug)"));
            // Overwriting the last row that parses would delete the blob with its last name.
            await db.db.batch([db.schemaStorageForReplica("y").values.putOp(ID, bigValue("e"))]);
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: ["!x!!values!" + ID], deletesStopped: true });
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(value), blobKeyOf(bigValue("e"))].sort());
            // Once the row is written again, the blob nothing names goes.
            await db.db.batch([db.getSchemaStorage().values.putOp(ID, bigValue("e"))]);
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 1, indexChanged: 0, damagedRows: [], deletesStopped: false });
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(bigValue("e"))]);
        } finally {
            await db.close();
        }
    });

    test("keeps only the blob a damaged row still shows the hash of, and deletes every other with its last name", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("d");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyReplicaKeys("x", "y", ["!values!" + ID]);
        const location = first.db.location;
        const stub = String((await rawRows(first)).get("!x!!values!" + ID));
        await first.close();
        // The row of `x` loses its end, after its hash.
        const raw = capabilities.levelDatabase.initialize(location);
        await raw.open();
        await raw.put("!x!!values!" + ID, stub.slice(0, stub.length - 2), { keyEncoding: "utf8", valueEncoding: "utf8" });
        await raw.close();
        const db = await getRootDatabase(capabilities);
        try {
            expect(capabilities.logger.logError).toHaveBeenCalledWith(
                { rows: ["!x!!values!" + ID], deletesStopped: false }, expect.stringContaining("(a bug)"));
            // The last row that parses goes; the damaged row still names the blob, so it stays.
            await db.db.batch([db.schemaStorageForReplica("y").values.putOp(ID, bigValue("e"))]);
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(value), blobKeyOf(bigValue("e"))].sort());
            // Every other blob goes with its last name, at once and in the cleanup.
            await db.db.batch([db.schemaStorageForReplica("y").values.putOp(ID, bigValue("f"))]);
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(value), blobKeyOf(bigValue("f"))].sort());
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: ["!x!!values!" + ID], deletesStopped: false });
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(value), blobKeyOf(bigValue("f"))].sort());
        } finally {
            await db.close();
        }
    });

    test("takes a small value that holds a key named stub for an ordinary value, not a damaged stub", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("k");
        // A value of any shape may hold a key named `stub`, even one shaped like a stub's.
        const small = { type: "entry_description", description: "d", details: { stub: 1, sha256: "ab".repeat(32), bytes: 5 } };
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value), first.getSchemaStorage().values.putOp("2-bbbbbbbbb", small)]);
        await first.close();
        const db = await getRootDatabase(capabilities);
        try {
            expect(capabilities.logger.logError).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("(a bug)"));
            expect(await db.getSchemaStorage().values.get("2-bbbbbbbbb")).toEqual(small);
            // Blobs are still deleted with their last name, and by the cleanup.
            const next = bigValue("l");
            await db.db.batch([db.getSchemaStorage().values.putOp(ID, next)]);
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(next)]);
            expect(await db.collectUnusedBlobs()).toEqual({ removedBlobs: 0, indexChanged: 0, damagedRows: [], deletesStopped: false });
        } finally {
            await db.close();
        }
    });

    test("loses no stale row to a crash between a range clear and the batch after it", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("s");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyReplicaKeys("x", "y", ["!values!" + ID]);
        const level = first.db;
        const prototype = Object.getPrototypeOf(level);
        let cleared = false;
        level._clear = async function (...args) {
            const out = await prototype._clear.apply(this, args);
            cleared = true;
            return out;
        };
        level._batch = async function (...args) {
            if (cleared) throw new Error("simulated crash");
            return await prototype._batch.apply(this, args);
        };
        await expect(first.clearReplicaStorage("y")).rejects.toThrow("simulated crash");
        delete level._batch;
        delete level._clear;
        expect((await rawRows(first)).has(INDEX_ROW_OF_Y)).toBe(true);
        await first.close();
        const db = await getRootDatabase(capabilities);
        try {
            await expectIndexMatchesRows(db);
            // With the stale row gone, overwriting the last name deletes the blob at once.
            const next = bigValue("t");
            await db.db.batch([db.getSchemaStorage().values.putOp(ID, next)]);
            expect(blobKeys(await rawRows(db))).toEqual([blobKeyOf(next)]);
        } finally {
            await db.close();
        }
    });

    test("a full storage that refuses the mend, the recount and the stale mirror marker's delete still opens, with them in memory", async () => {
        const { capabilities, db: first } = await openBrowserDatabase();
        const value = bigValue("f");
        await first.db.batch([first.getSchemaStorage().values.putOp(ID, value)]);
        await first.copyWholeReplica("x", "y");
        await first.setCurrentReplicaPointer("y");
        await first.setCurrentReplicaPointer("x");
        expect(await first.inactiveReplicaIsFaithful()).toBe(true);
        await first.close();
        // The index misses a row, the count is to be recounted, and an older build wrote
        // the inactive replica without the hook, so the mirror marker is stale.
        const unhooked = capabilities.levelDatabase.initialize(path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH));
        await unhooked.open();
        await unhooked.del(INDEX_ROW_OF_Y, { keyEncoding: "utf8" });
        await unhooked.put("!storage!recount", "true", { keyEncoding: "utf8", valueEncoding: "utf8" });
        await unhooked.put("!y!!journal!state", "{\"written\":\"elsewhere\"}", { keyEncoding: "utf8", valueEncoding: "utf8" });
        await unhooked.close();

        // Every write of the Level database fails as a full storage fails it.
        const full = { on: true };
        const initialize = capabilities.levelDatabase.initialize;
        capabilities.levelDatabase.initialize = (/** @type {string} */ databasePath) => {
            const level = initialize(databasePath);
            const prototype = Object.getPrototypeOf(level);
            for (const method of ["_batch", "_put", "_del", "_clear"]) {
                level[method] = async function (...args) {
                    if (full.on) throw Object.assign(new Error(""), { name: "QuotaExceededError" });
                    return await prototype[method].apply(this, args);
                };
            }
            return level;
        };
        const opened = await getRootDatabase(capabilities);
        try {
            expect(await opened.getSchemaStorage().values.get(ID)).toEqual(value);
            expect(await opened.inactiveReplicaIsFaithful()).toBe(false);
            const measured = await measureStoredBytes(opened.db);
            expect(opened.storedBytesUsage().storedBytes).toBe(measured.bytes);
            expect(opened.storedBytesUsage().blobBytes).toBe(measured.blobBytes);
            // Nothing was written: what was to be mended is as it was on disk.
            const rows = await rawRows(opened);
            expect(rows.has(INDEX_ROW_OF_Y)).toBe(false);
            expect(rows.has("!storage!recount")).toBe(true);
            expect(rows.has("!_meta!mirror")).toBe(true);
        } finally {
            await opened.close();
        }

        full.on = false;
        const db = await getRootDatabase(capabilities);
        try {
            await expectIndexMatchesRows(db);
            const rows = await rawRows(db);
            expect(rows.has("!storage!recount")).toBe(false);
            expect(rows.has("!_meta!mirror")).toBe(false);
        } finally {
            await db.close();
        }
    });
});
