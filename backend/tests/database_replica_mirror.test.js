/**
 * The inactive replica is known to be what it was when the replica pointer left it.
 *
 * `replica_mirror.js` records, with every move of the pointer, the replica the pointer
 * leaves and its Journal state. A staged synchronization relies on it to bring that
 * replica up to the active one by the Journal records between them rather than copying
 * the whole replica. These tests check that every way the inactive replica can change
 * drops the record, that what cannot change it keeps the record, and that a pointer move
 * carries the checkpoint's render base only when asked to.
 */

const path = require("path");
const {
    checkpointDatabase,
    getRootDatabase,
    LIVE_DATABASE_WORKING_PATH,
} = require("../src/generators/incremental_graph/database");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubDatetime, stubLogger } = require("./stubs");

jest.setTimeout(60000);

function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubLogger(capabilities);
    return capabilities;
}

/** How many keys the last incremental checkpoint render examined, if it was incremental. */
function lastIncrementalCount(capabilities) {
    const calls = capabilities.logger.logDebug.mock.calls.filter(
        ([, message]) => message === "Rendered only the changed keys for checkpoint"
    );
    const last = calls[calls.length - 1];
    return last === undefined ? undefined : last[0].rendered;
}

/** A database whose active replica `x` holds `n` value rows and whose pointer moved once. */
async function seededWithMarker(capabilities, n) {
    const db = await getRootDatabase(capabilities);
    await db.setGlobalVersion(db.getVersion());
    for (let i = 0; i < n; i += 1) {
        await db._rawPut(`!x!!values!{"head":"event","args":["e${i}"]}`, { index: i });
    }
    // Move to y and back, so that the marker names y and y holds x's rows.
    await db.copyWholeReplica("x", "y");
    await db.setCurrentReplicaPointer("y");
    await db.setCurrentReplicaPointer("x");
    return db;
}

describe("the inactive replica's mirror marker", () => {
    test("a pointer move records the replica it leaves, and a write of that replica drops it", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 3);
        try {
            expect(db.otherReplicaName()).toBe("y");
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            // A write of the active replica keeps it.
            await db._rawPut('!x!!values!{"head":"event","args":["more"]}', { index: 9 });
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            // A write of the inactive replica, through any storage interface, drops it.
            await db.schemaStorageForReplica("y").values.put(
                /** @type {any} */ ('{"head":"event","args":["stray"]}'), /** @type {any} */ ({ index: 1 })
            );
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a batch that fails keeps dropping the marker on later writes", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 1);
        try {
            const key = '!y!!values!{"head":"event","args":["stray"]}';
            const raw = /** @type {any} */ (db).db;
            await expect(raw.batch([
                { type: "put", key, value: "{}", valueEncoding: "utf8" },
                { type: "put", key: 42, value: "{}", valueEncoding: "unknown-encoding" },
            ])).rejects.toBeDefined();
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            await db._rawPut(key, { index: 1 });
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a catch-up copy that stops after its first batch leaves no marker, so the next catch-up copies the whole replica", async () => {
        const capabilities = getTestCapabilities();
        const db = await getRootDatabase(capabilities);
        try {
            await db.setGlobalVersion(db.getVersion());
            // More keys than one copy batch holds, so the copy takes two batches.
            const keys = [];
            for (let i = 0; i < 4100; i += 1) keys.push(`!values!{"head":"event","args":["e${i}"]}`);
            await db._rawPutAll(keys.map((key, index) => ({ key: "!x!" + key, value: { index } })));
            await db.copyWholeReplica("x", "y");
            await db.setCurrentReplicaPointer("y");
            await db.setCurrentReplicaPointer("x");
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            await db._rawPutAll(keys.map((key, index) => ({ key: "!x!" + key, value: { index, changed: true } })));

            const raw = /** @type {any} */ (db).db;
            const batch = raw.batch.bind(raw);
            let calls = 0;
            raw.batch = (/** @type {Array<unknown>} */ ...args) => {
                calls += 1;
                if (calls === 2) return Promise.reject(new Error("disk full"));
                return batch(...args);
            };
            await expect(db.copyReplicaKeys("x", "y", keys)).rejects.toThrow("disk full");
            raw.batch = batch;
            expect(calls).toBe(2);
            // The first batch reached the replica and deleted the marker with it.
            expect(await db._mirrorMarker()).toBeUndefined();
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a catch-up copy reads its keys together and copies each one, absent ones as deletions", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 300);
        try {
            const innerKey = (/** @type {number} */ i) => `!values!{"head":"event","args":["e${i}"]}`;
            const keys = Array.from({ length: 300 }, (_, i) => innerKey(i));
            // One row changed, one gone, and one the other replica never had.
            await db._rawPut("!x!" + innerKey(5), { index: "changed" });
            await db._rawDel("!x!" + innerKey(6));
            await db._rawPut("!x!" + innerKey(300), { index: 300 });
            keys.push(innerKey(300));

            const raw = /** @type {any} */ (db).db;
            const single = jest.spyOn(raw, "get");
            const together = jest.spyOn(raw, "getMany");
            expect(await db.copyReplicaKeys("x", "y", keys)).toBe(301);
            // In a browser each separate read is a transaction of its own, and these reads
            // were a large part of the time it took to take in one entry from elsewhere.
            expect(single).not.toHaveBeenCalled();
            expect(together).toHaveBeenCalledTimes(1);
            single.mockRestore();
            together.mockRestore();

            const values = db.schemaStorageForReplica("y").values;
            const read = (/** @type {number} */ i) => values.get(/** @type {any} */ (innerKey(i).slice("!values!".length)));
            expect(await read(4)).toEqual({ index: 4 });
            expect(await read(5)).toEqual({ index: "changed" });
            expect(await read(6)).toBeUndefined();
            expect(await read(300)).toEqual({ index: 300 });
        } finally {
            await db.close();
        }
    });

    test("a clear of that replica drops it, and a clear of another sublevel keeps it", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 2);
        try {
            await db.clearSyncStaging();
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            await db.replicaNamespaceSublevel("x").sublevel("values", { valueEncoding: "json" }).clear();
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
            await db.replicaNamespaceSublevel("y").sublevel("values", { valueEncoding: "json" }).clear();
            expect(await db.inactiveReplicaIsFaithful()).toBe(false);
        } finally {
            await db.close();
        }
    });

    test("a Journal state written without the hook is noticed when the database opens", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 2);
        expect(await db.inactiveReplicaIsFaithful()).toBe(true);
        await db.close();
        // An older build writes the inactive replica without this build's hook.
        const databasePath = path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH);
        const unhooked = capabilities.levelDatabase.initialize(databasePath);
        await unhooked.open();
        await unhooked.put("!y!!journal!state", "{\"written\":\"elsewhere\"}", { valueEncoding: "utf8" });
        await unhooked.close();
        const reopened = await getRootDatabase(capabilities);
        try {
            expect(await reopened.inactiveReplicaIsFaithful()).toBe(false);
            // And the marker is gone for good, not only mismatched.
            expect(await /** @type {any} */ (reopened)._mirrorMarker()).toBeUndefined();
        } finally {
            await reopened.close();
        }
    });

    test("a pointer move that carries the render base names the new replica and keeps its token", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 4);
        try {
            await db._rawPut("!x!!journal!state", "the rendered state");
            await checkpointDatabase(capabilities, "base", db);
            const before = JSON.parse(String(await db._renderBase()));
            await db.copyWholeReplica("x", "y");
            await db.setCurrentReplicaPointer("y", { carryRenderBase: true });
            const after = JSON.parse(String(await db._renderBase()));
            // The next checkpoint renders what the Journal records since the rendered state
            // reach, which the staged synchronization tests check against a full render.
            expect(after).toEqual({ ...before, replica: "y" });
            // The replica the pointer left is the one the marker names now.
            expect(db.otherReplicaName()).toBe("x");
            expect(await db.inactiveReplicaIsFaithful()).toBe(true);
        } finally {
            await db.close();
        }
    });

    test("a pointer move that does not carry the render base makes the next checkpoint a full one", async () => {
        const capabilities = getTestCapabilities();
        const db = await seededWithMarker(capabilities, 5);
        try {
            await checkpointDatabase(capabilities, "base", db);
            capabilities.logger.logDebug.mockClear();
            await db.setCurrentReplicaPointer("y");
            await checkpointDatabase(capabilities, "after the move", db);
            expect(lastIncrementalCount(capabilities)).toBeUndefined();
        } finally {
            await db.close();
        }
    });
});
