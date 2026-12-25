/**
 * A crash at any durable write of a migration which copies its history in many batches.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

jest.mock("../src/generators/incremental_graph/database/constants", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database/constants"),
    RAW_BATCH_CHUNK_SIZE: 10,
}));
jest.mock("../src/generators/incremental_graph/database", () => ({
    ...jest.requireActual("../src/generators/incremental_graph/database"),
    checkpointMigration: async (_capabilities, _database, _before, _after, callback) => await callback(),
}));

const { RAW_BATCH_CHUNK_SIZE } = require("../src/generators/incremental_graph/database");
const { contentsOf, differences, makeHost, migrate, publishHistory } = require("./long_history_helpers");

jest.setTimeout(120000);

test("a migration leaves the active replica untouched by a crash at any write, and succeeds when run again", async () => {
    const host = makeHost();
    await publishHistory(host, 5 * RAW_BATCH_CHUNK_SIZE);
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "migration-streaming-"));
    const restore = () => {
        fs.rmSync(host.directory, { recursive: true, force: true });
        fs.cpSync(saved, host.directory, { recursive: true });
    };
    fs.cpSync(host.directory, saved, { recursive: true });
    const before = await contentsOf(host);
    try {
        Object.assign(host.control, { counting: true, count: 0 });
        await migrate(host);
        host.control.counting = false;
        const writes = host.control.count;
        const after = await contentsOf(host);
        expect(after.name).not.toBe(before.name);

        const failures = [];
        for (let crashAt = 1; crashAt <= writes; crashAt += 1) {
            restore();
            Object.assign(host.control, { counting: true, count: 0, crashAt });
            await expect(migrate(host)).rejects.toThrow();
            Object.assign(host.control, { counting: false, crashAt: Infinity });
            const crashed = await contentsOf(host);
            if (crashed.name === before.name) {
                failures.push(...differences(crashed.active, before.active).map((key) => crashAt + " changed the active " + key));
                await migrate(host);
            } else if (crashAt <= writes - 3) {
                // Only the last writes of a cutover may follow the pointer.
                failures.push(crashAt + " moved the pointer early");
            }
            const retried = await contentsOf(host);
            if (retried.name !== after.name) failures.push(crashAt + " retried into " + retried.name);
            failures.push(...differences(retried.active, after.active).map((key) => crashAt + " retried differs at " + key));
        }
        expect(failures).toEqual([]);
    } finally {
        fs.rmSync(saved, { recursive: true, force: true });
    }
});

test("a clear which stops part-way leaves the first records of the copy it removes, and no other key without them", async () => {
    const host = makeHost();
    await publishHistory(host, 5 * RAW_BATCH_CHUNK_SIZE);
    Object.assign(host.control, { counting: true, count: 0 });
    const saved = fs.mkdtempSync(path.join(os.tmpdir(), "migration-crash-"));
    fs.cpSync(host.directory, saved, { recursive: true });
    await migrate(host);
    const writes = host.control.count;
    const restore = () => {
        fs.rmSync(host.directory, { recursive: true, force: true });
        fs.cpSync(saved, host.directory, { recursive: true });
    };
    try {
        // An attempt which stops at its cutover leaves its whole Journal in the target.
        restore();
        Object.assign(host.control, { count: 0, crashAt: writes - 3 });
        await expect(migrate(host)).rejects.toThrow("injected crash");
        Object.assign(host.control, { counting: false, crashAt: Infinity });
        const isJournalKey = (/** @type {string} */ key) => key.startsWith("!journal!");
        const isRecordKey = (/** @type {string} */ key) => key.startsWith("!journal!record|");
        const copied = [...(await contentsOf(host)).inactive.keys()].filter(isJournalKey);
        const records = copied.filter(isRecordKey);
        expect(copied.length).toBeGreaterThan(records.length);
        fs.rmSync(saved, { recursive: true });
        fs.cpSync(host.directory, saved, { recursive: true });

        const partial = [];
        for (let crashAt = 1; ; crashAt += 1) {
            restore();
            Object.assign(host.control, { counting: true, count: 0, crashAt });
            await expect(migrate(host)).rejects.toThrow("injected crash");
            Object.assign(host.control, { counting: false, crashAt: Infinity });
            const left = [...(await contentsOf(host)).inactive.keys()].filter(isJournalKey);
            const leftRecords = left.filter(isRecordKey);
            // Past the clear, the target holds only what the new copy wrote.
            if (leftRecords.length < records.length - 3) break;
            expect(leftRecords).toEqual(records.slice(0, leftRecords.length));
            if (left.length < copied.length) partial.push([left.length - leftRecords.length, records.length - leftRecords.length]);
        }
        // Other keys go while every record is there; records go when no other key is left.
        expect(partial.some(([others, removed]) => others > 0 && removed === 0)).toBe(true);
        expect(partial.some(([others, removed]) => others === 0 && removed > 0)).toBe(true);
        expect(partial.filter(([others, removed]) => others > 0 && removed > 0)).toEqual([]);
    } finally {
        fs.rmSync(saved, { recursive: true, force: true });
    }
});
