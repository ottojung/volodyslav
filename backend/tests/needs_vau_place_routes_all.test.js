/**
 * Every route that can read a dropped value answers 503 with `needsVauPlace` when that
 * read needs vau.place and vau.place cannot be reached, never 500
 * (`docs/specs/skrynia-local-storage-limit.md`, "Reads outside a pull"). The test round
 * of Dec 28 found the entry assets list answering 500 "Internal server error".
 */

jest.mock("../src/entry", () => ({
    ...jest.requireActual("../src/entry"),
    getEntryById: jest.fn(),
    deleteEntry: jest.fn(),
    restoreEntry: jest.fn(),
}));
jest.mock("../src/config_api", () => ({ getConfig: jest.fn(), setConfig: jest.fn() }));
jest.mock("../src/ontology_api", () => ({ getOntology: jest.fn(), setOntology: jest.fn() }));

const entry = require("../src/entry");
const configApi = require("../src/config_api");
const ontologyApi = require("../src/ontology_api");
const { makeMissingDataError } = require("../src/generators/incremental_graph/database");
const { withMissingDataRestarts } = require("../src/generators/incremental_graph/missing_data");
const { handleEntryAssets } = require("../src/routes/entries/assets");
const { handleEntryDelete } = require("../src/routes/entries/delete");
const { handleEntryRestore } = require("../src/routes/entries/restore");
const { routeErrorHandler } = require("../src/server");
const entriesRoutes = require("../src/routes/entries");
const configRoutes = require("../src/routes/config");
const ontologyRoutes = require("../src/routes/ontology");
const diarySummaryRoutes = require("../src/routes/diary_summary");

const OFFLINE = {
    reachable: () => false,
    fetchValue: async () => undefined,
    isUnreachable: () => true,
    pin: () => () => undefined,
};

/** The error a read that needs vau.place throws while it cannot be reached. */
async function needsVauPlace() {
    return await withMissingDataRestarts(
        OFFLINE,
        async () => { throw makeMissingDataError("node", "1".repeat(64), "value"); }
    ).catch((e) => e);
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
        ...overrides,
    };
}

const REQ_ID = { identifier: "test-request" };

/** What a route answered, as far as this test looks. */
function answered(res) {
    return { status: res.statusCode, needsVauPlace: res.body?.needsVauPlace };
}

const NEEDS_VAU_PLACE = { status: 503, needsVauPlace: true };

/** The handler a router registered for `method` and `path`. */
function routeHandler(router, method, path) {
    const layer = router.stack.find((l) => l.route?.path === path && l.route.methods[method]);
    if (layer === undefined) throw new Error("no route " + method + " " + path);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

describe("a route that needs vau.place while it cannot be reached", () => {
    let needs;
    beforeAll(async () => { needs = await needsVauPlace(); });

    test("GET /entries/:id/assets answers 503, not 500", async () => {
        entry.getEntryById.mockRejectedValue(needs);
        const res = fakeResponse();
        await handleEntryAssets({ params: { id: "e1" } }, res, capabilities(), REQ_ID);
        expect(answered(res)).toEqual(NEEDS_VAU_PLACE);
    });

    test("deleting and restoring an entry answer 503", async () => {
        entry.deleteEntry.mockRejectedValue(needs);
        entry.restoreEntry.mockRejectedValue(needs);
        const deleted = fakeResponse();
        await handleEntryDelete({ query: { id: "e1" } }, deleted, capabilities(), REQ_ID);
        expect(answered(deleted)).toEqual(NEEDS_VAU_PLACE);
        const restored = fakeResponse();
        await handleEntryRestore({ query: { id: "e1" } }, restored, capabilities(), REQ_ID);
        expect(answered(restored)).toEqual(NEEDS_VAU_PLACE);
    });

    test("the entries router answers 503 for an error its handler lets through", async () => {
        const caps = capabilities({
            seed: { generate: () => 1 },
            interface: {
                isInitialized: () => true,
                getDeletedEntryIds: async () => { throw needs; },
            },
        });
        const router = entriesRoutes.makeRouter(caps);
        const res = fakeResponse();
        await routeHandler(router, "get", "/entries/:id/additional-properties")({ params: { id: "e1" }, query: {} }, res);
        expect(answered(res)).toEqual(NEEDS_VAU_PLACE);
    });

    test("reading and saving the config and the ontology answer 503", async () => {
        configApi.getConfig.mockRejectedValue(needs);
        ontologyApi.getOntology.mockRejectedValue(needs);
        const caps = capabilities();
        const config = fakeResponse();
        await routeHandler(configRoutes.makeRouter(caps), "get", "/config")({}, config);
        expect(answered(config)).toEqual(NEEDS_VAU_PLACE);
        const ontology = fakeResponse();
        await routeHandler(ontologyRoutes.makeRouter(caps), "get", "/ontology")({}, ontology);
        expect(answered(ontology)).toEqual(NEEDS_VAU_PLACE);
    });

    test("the diary summary answers 503", async () => {
        const caps = capabilities({ interface: { isInitialized: () => true, getDiarySummary: async () => { throw needs; } } });
        const res = fakeResponse();
        await routeHandler(diarySummaryRoutes.makeRouter(caps), "get", "/diary-summary")({}, res);
        expect(answered(res)).toEqual(NEEDS_VAU_PLACE);
    });

    test("the error handler every route falls through to answers 503, and 500 for anything else", async () => {
        const caps = capabilities();
        const res = fakeResponse();
        routeErrorHandler(caps)(needs, { path: "/graph/nodes", method: "GET" }, res, () => undefined);
        expect(answered(res)).toEqual(NEEDS_VAU_PLACE);
        expect(caps.logger.logError).not.toHaveBeenCalled();
        const other = fakeResponse();
        routeErrorHandler(caps)(new Error("boom"), { path: "/graph/nodes", method: "GET" }, other, () => undefined);
        expect(other.statusCode).toBe(500);
    });
});
