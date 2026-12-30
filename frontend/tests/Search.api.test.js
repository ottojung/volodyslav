jest.mock("../src/DescriptionEntry/logger.js", () => ({
    logger: {
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
    },
}));

jest.mock("../src/api_base_url.js", () => ({
    API_BASE_URL: "/api",
}));

import { deleteEntryById, restoreEntryById, searchDeletedEntries, reloadDeletedPages, searchEntries, fetchEntryById, NEEDS_VAU_PLACE_TEXT } from "../src/Search/api.js";

function entry(id) {
    return {
        id,
        date: "2023-01-01T10:00:00.000Z",
        input: "food - pizza",
        original: "food - pizza",
        creator: { name: "test", uuid: "test-uuid", version: "1.0" },
    };
}

function makeResponse(status, data) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(data),
    };
}

describe("Search api: deleted entries", () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    it("deleteEntryById counts a 404 (already deleted) as done", async () => {
        global.fetch.mockResolvedValue(makeResponse(404, { error: "Entry not found" }));
        await expect(deleteEntryById("a b")).resolves.toBe(true);
        expect(global.fetch).toHaveBeenCalledWith("/api/entries?id=a%20b", { method: "DELETE" });
    });

    it("deleteEntryById reports other failures", async () => {
        global.fetch.mockResolvedValue(makeResponse(500, { error: "Internal server error" }));
        await expect(deleteEntryById("x")).resolves.toBe(false);
    });

    it("restoreEntryById posts to the restore route", async () => {
        global.fetch.mockResolvedValue(makeResponse(200, { success: true }));
        await expect(restoreEntryById("a b")).resolves.toBe(true);
        expect(global.fetch).toHaveBeenCalledWith("/api/entries/restore?id=a%20b", { method: "POST" });
    });

    it("restoreEntryById reports a failure", async () => {
        global.fetch.mockResolvedValue(makeResponse(404, { error: "Deleted entry not found" }));
        await expect(restoreEntryById("x")).resolves.toBe(false);
    });

    it("searchDeletedEntries asks for the deleted list", async () => {
        global.fetch.mockResolvedValue(makeResponse(200, { results: [], next: null }));
        await expect(searchDeletedEntries("food", 2)).resolves.toEqual({ results: [], hasMore: false });
        const url = global.fetch.mock.calls[0][0];
        expect(url).toContain("page=2");
        expect(url).toContain("search=food");
        expect(url).toContain("deleted=true");
    });

    it("reloadDeletedPages fetches each page and joins them", async () => {
        global.fetch
            .mockResolvedValueOnce(makeResponse(200, { results: [entry("a")], next: "/api/entries?page=2" }))
            .mockResolvedValueOnce(makeResponse(200, { results: [entry("b")], next: "/api/entries?page=3" }))
            .mockResolvedValueOnce(makeResponse(200, { results: [entry("c")], next: "/api/entries?page=4" }));
        const reloaded = await reloadDeletedPages("", 3);
        expect(reloaded.error).toBeUndefined();
        expect(reloaded.hasMore).toBe(true);
        expect(reloaded.results.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
        const pages = global.fetch.mock.calls.map(([url]) => new URL(url, "http://x").searchParams.get("page"));
        expect(pages).toEqual(["1", "2", "3"]);
    });

    it("reloadDeletedPages stops at the last page and reports errors", async () => {
        global.fetch.mockResolvedValueOnce(makeResponse(200, { results: [entry("a")], next: null }));
        await expect(reloadDeletedPages("", 3)).resolves.toMatchObject({ hasMore: false });
        expect(global.fetch).toHaveBeenCalledTimes(1);

        global.fetch.mockReset();
        global.fetch.mockResolvedValueOnce(makeResponse(500, {}));
        await expect(reloadDeletedPages("", 2)).resolves.toMatchObject({ error: "Failed to fetch results" });
    });
});

describe("Search api: data kept on vau.place only", () => {
    beforeEach(() => {
        global.fetch = jest.fn();
    });

    it("the list shows the engine's plain words when the browser's storage is full", async () => {
        const words = "This browser's storage is full, and this needed to write to it, so it was not done.";
        global.fetch.mockResolvedValue(makeResponse(507, { error: words, storageFull: true }));
        await expect(searchEntries("")).resolves.toEqual({ results: [], hasMore: false, error: words });
    });

    it("the list says it needs vau.place when the server answers so", async () => {
        global.fetch.mockResolvedValue(makeResponse(503, { error: "needs vau.place", needsVauPlace: true }));
        await expect(searchEntries("")).resolves.toEqual({ results: [], hasMore: false, error: NEEDS_VAU_PLACE_TEXT, needsVauPlace: true });
    });

    it("an entry says it needs vau.place when the server answers so", async () => {
        global.fetch.mockResolvedValue(makeResponse(503, { error: "needs vau.place", needsVauPlace: true }));
        await expect(fetchEntryById("x")).resolves.toEqual({ needsVauPlace: NEEDS_VAU_PLACE_TEXT });
    });

    it("an update's own words reach the page", async () => {
        const words = "This update needs vau.place once, which cannot be reached now. It starts again once this browser is online.";
        global.fetch.mockResolvedValue(makeResponse(503, { error: words, needsVauPlace: true, ownWords: true }));
        await expect(fetchEntryById("x")).resolves.toEqual({ needsVauPlace: words });
        await expect(searchEntries("")).resolves.toEqual({ results: [], hasMore: false, error: words, needsVauPlace: true });
    });

    it("any other 503 is an ordinary failure", async () => {
        global.fetch.mockResolvedValue(makeResponse(503, { error: "busy" }));
        await expect(fetchEntryById("x")).resolves.toBeNull();
        await expect(searchEntries("")).resolves.toEqual({ results: [], hasMore: false, error: "Failed to fetch results" });
    });
});
