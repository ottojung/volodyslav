/**
 * Every route that may write answers 507 with plain words when the browser's storage is
 * full, wherever the refusal is caught, never 500 (`docs/specs/skrynia-browser-runtime.md`,
 * "Storage full"). The test round of Dec 30 found deletes answering 500 "Internal server
 * error" on a full storage, and Firefox's own name for the refusal not known at all.
 */

jest.mock("../src/entry", () => ({
    ...jest.requireActual("../src/entry"),
    getEntries: jest.fn(),
    getEntryById: jest.fn(),
    createEntry: jest.fn(),
    deleteEntry: jest.fn(),
    restoreEntry: jest.fn(),
}));
jest.mock("../src/config_api", () => ({ getConfig: jest.fn(), setConfig: jest.fn() }));
jest.mock("../src/ontology_api", () => ({ getOntology: jest.fn(), setOntology: jest.fn() }));

const entry = require("../src/entry");
const configApi = require("../src/config_api");
const ontologyApi = require("../src/ontology_api");
const { STORAGE_FULL_MESSAGE, isStorageFullError } = require("../src/storage_full");
const { handleEntryDelete } = require("../src/routes/entries/delete");
const { handleEntryRestore } = require("../src/routes/entries/restore");
const { handleEntriesGet } = require("../src/routes/entries/list");
const { handleEntryPost } = require("../src/routes/entries/post");
const { handleEntryGetById } = require("../src/routes/entries/get_by_id");
const configRoutes = require("../src/routes/config");
const ontologyRoutes = require("../src/routes/ontology");
const diarySummaryRoutes = require("../src/routes/diary_summary");
const writer = require("../src/filesystem/writer");
const creator = require("../src/filesystem/creator");
const copier = require("../src/filesystem/copier");
const appender = require("../src/filesystem/appender");
const mover = require("../src/filesystem/mover");

/** What IndexedDB fails a write with when the storage is full, with no message. */
function quotaExceeded() {
    return new DOMException("", "QuotaExceededError");
}

/** What Firefox's file layer fails a write with when its storage group is full. */
function firefoxNoDeviceSpace() {
    const error = new Error("[Exception... \"File error: No device space\" nsresult: \"0x80520010 (NS_ERROR_FILE_NO_DEVICE_SPACE)\"]");
    error.name = "NS_ERROR_FILE_NO_DEVICE_SPACE";
    return error;
}

function fakeResponse() {
    const res = { headersSent: false, statusCode: 200, body: undefined };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (body) => { res.body = body; res.headersSent = true; return res; };
    return res;
}

function capabilities(overrides = {}) {
    return {
        logger: { logError: jest.fn(), logInfo: jest.fn(), logWarning: jest.fn(), logDebug: jest.fn() },
        temporary: { deleteBlob: jest.fn(async () => undefined), deleteDone: jest.fn(async () => undefined) },
        ...overrides,
    };
}

const REQ_ID = { identifier: "test-request" };
const STORAGE_FULL = { status: 507, body: { error: STORAGE_FULL_MESSAGE, storageFull: true } };

/** @param {*} res */
function answered(res) {
    return { status: res.statusCode, body: res.body };
}

/** The handler a router registered for `method` and `path`. */
function routeHandler(router, method, path) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
    if (layer === undefined) throw new Error("no route " + method + " " + path);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

describe("a full storage's refusal", () => {
    test("is known by every name a browser gives it, also as a cause, and nothing else is", () => {
        expect(isStorageFullError(quotaExceeded())).toBe(true);
        expect(isStorageFullError(firefoxNoDeviceSpace())).toBe(true);
        const coded = new DOMException("The current transaction exceeded its quota limitations.", "QuotaExceededError");
        expect(coded.code).toBe(22);
        expect(isStorageFullError(new Error("outer", { cause: new Error("middle", { cause: coded }) }))).toBe(true);
        expect(isStorageFullError(new DOMException("", "AbortError"))).toBe(false);
        // Firefox refuses a connection's next write so, right after one failed for want of space.
        const afterFull = new DOMException("A mutation operation was attempted on a database that did not allow mutations.", "InvalidStateError");
        expect(isStorageFullError(new Error("wrapped", { cause: afterFull }))).toBe(true);
        expect(isStorageFullError(Object.assign(new Error("x"), { name: "InvalidStateError", result: 0x80660006 }))).toBe(true);
        // Any other invalid state is not the storage's.
        expect(isStorageFullError(new DOMException("The database connection is closing.", "InvalidStateError"))).toBe(false);
        expect(isStorageFullError(Object.assign(new Error("a system error"), { code: "ENOSPC" }))).toBe(false);
        expect(isStorageFullError({ code: 22 })).toBe(false);
    });

    test("is kept as the cause of a file write that failed", async () => {
        const realFs = jest.requireActual("fs").promises;
        const spy = jest.spyOn(realFs, "writeFile").mockRejectedValue(firefoxNoDeviceSpace());
        try {
            const failed = await writer.make().writeFile({ path: "/nowhere/file" }, "text").catch((error) => error);
            expect(writer.isFileWriterError(failed)).toBe(true);
            expect(isStorageFullError(failed)).toBe(true);
        } finally {
            spy.mockRestore();
        }
    });

    test("is kept as the cause of a file create, copy, append or move that failed", async () => {
        const realFs = jest.requireActual("fs").promises;
        const spies = ["mkdir", "copyFile", "appendFile", "rename", "writeFile"].map((method) => jest.spyOn(realFs, method).mockRejectedValue(firefoxNoDeviceSpace()));
        try {
            const failures = await Promise.all([
                creator.make().createFile("/nowhere/file").catch((error) => error),
                creator.make().createDirectory("/nowhere/dir").catch((error) => error),
                copier.make().copyFile({ path: "/nowhere/a" }, "/nowhere/b").catch((error) => error),
                appender.make().appendFile({ path: "/nowhere/file" }, "text").catch((error) => error),
                mover.make().moveFile({ path: "/nowhere/a" }, "/nowhere/b").catch((error) => error),
                mover.make().moveDirectory("/nowhere/a", "/nowhere/b").catch((error) => error),
            ]);
            expect(failures.map((failure) => failure instanceof Error && isStorageFullError(failure))).toEqual([true, true, true, true, true, true]);
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
    });
});

describe("a route whose write the full storage refuses", () => {
    test("deleting and restoring an entry answer 507", async () => {
        entry.deleteEntry.mockRejectedValue(new Error("wrapped", { cause: quotaExceeded() }));
        entry.restoreEntry.mockRejectedValue(firefoxNoDeviceSpace());
        const caps = capabilities();
        const deleted = fakeResponse();
        await handleEntryDelete({ query: { id: "e1" } }, deleted, caps, REQ_ID);
        expect(answered(deleted)).toEqual(STORAGE_FULL);
        const restored = fakeResponse();
        await handleEntryRestore({ query: { id: "e1" } }, restored, caps, REQ_ID);
        expect(answered(restored)).toEqual(STORAGE_FULL);
    });

    test("saving an entry answers 507 when the save itself is refused", async () => {
        entry.createEntry.mockRejectedValue(quotaExceeded());
        const saved = fakeResponse();
        const req = { body: { rawInput: "a note", clientTimezone: "UTC" }, files: [] };
        await handleEntryPost(req, saved, capabilities(), REQ_ID);
        expect(entry.createEntry).toHaveBeenCalled();
        expect(answered(saved)).toEqual(STORAGE_FULL);
    });

    test("listing entries and reading one answer 507, as reading may keep what it worked out", async () => {
        entry.getEntries.mockRejectedValue(quotaExceeded());
        entry.getEntryById.mockRejectedValue(quotaExceeded());
        const listed = fakeResponse();
        await handleEntriesGet({ query: {}, protocol: "http", get: () => "localhost", baseUrl: "/api", path: "/entries" }, listed, capabilities(), REQ_ID);
        expect(answered(listed)).toEqual(STORAGE_FULL);
        const one = fakeResponse();
        await handleEntryGetById({ params: { id: "e1" }, query: {} }, one, capabilities(), REQ_ID);
        expect(answered(one)).toEqual(STORAGE_FULL);
    });

    test("reading the config, the ontology and the diary summary answer 507", async () => {
        configApi.getConfig.mockRejectedValue(quotaExceeded());
        ontologyApi.getOntology.mockRejectedValue(quotaExceeded());
        const caps = capabilities();
        const config = fakeResponse();
        await routeHandler(configRoutes.makeRouter(caps), "get", "/config")({}, config);
        expect(answered(config)).toEqual(STORAGE_FULL);
        const ontology = fakeResponse();
        await routeHandler(ontologyRoutes.makeRouter(caps), "get", "/ontology")({}, ontology);
        expect(answered(ontology)).toEqual(STORAGE_FULL);
        const summaryCaps = capabilities({ interface: { isInitialized: () => true, getDiarySummary: async () => { throw quotaExceeded(); } } });
        const summary = fakeResponse();
        await routeHandler(diarySummaryRoutes.makeRouter(summaryCaps), "get", "/diary-summary")({}, summary);
        expect(answered(summary)).toEqual(STORAGE_FULL);
    });
});
