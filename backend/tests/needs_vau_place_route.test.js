/**
 * A route answers a read that needs vau.place, when vau.place cannot be reached, with a
 * 503 the page can tell from other failures (`docs/specs/skrynia-local-storage-limit.md`,
 * "Reads outside a pull").
 */

const { makeMissingDataError } = require("../src/generators/incremental_graph/database");
const { withMissingDataRestarts } = require("../src/generators/incremental_graph/missing_data");
const { NEEDS_VAU_PLACE_MESSAGE, answerNeedsVauPlace } = require("../src/routes/needs_vau_place");
const { GrantTransportError } = require("../src/skrynia/errors");
const { UPDATE_NEEDS_VAU_PLACE_MESSAGE, withUpdateWording } = require("../src/generators/interface/update_wording");

const SHA = (n) => String(n).padStart(64, "0");

const OFFLINE = {
    reachable: () => false,
    fetchValue: async () => undefined,
    isUnreachable: () => true,
    pin: () => () => undefined,
};

describe("the answer of a route that needs vau.place", () => {
    function fakeResponse() {
        const res = { headersSent: false, statusCode: 200, body: undefined };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => { res.body = body; res.headersSent = true; return res; };
        return res;
    }

    test("is a 503 the page can tell from other failures", async () => {
        const needs = await withMissingDataRestarts(
            OFFLINE,
            async () => { throw makeMissingDataError("node", SHA(1), "value"); }
        ).catch((e) => e);
        const res = fakeResponse();
        expect(answerNeedsVauPlace(res, needs)).toBe(true);
        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({ error: expect.stringMatching(/needs vau\.place/), needsVauPlace: true });

        const other = fakeResponse();
        expect(answerNeedsVauPlace(other, new Error("boom"))).toBe(false);
        expect(other.body).toBeUndefined();
    });

    test("is the same 503 for a call to vau.place that got no answer, also as the cause of another error", () => {
        const unanswered = new GrantTransportError("offline");
        const res = fakeResponse();
        expect(answerNeedsVauPlace(res, unanswered)).toBe(true);
        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({ error: NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true });

        const wrapped = fakeResponse();
        expect(answerNeedsVauPlace(wrapped, new Error("Loading the diary failed", { cause: unanswered }))).toBe(true);
        expect(wrapped.statusCode).toBe(503);
    });

    test("gives an update's own words, marked so the page shows them", async () => {
        const needs = await withUpdateWording(() => withMissingDataRestarts(
            OFFLINE,
            async () => { throw makeMissingDataError("node", SHA(2), "value"); }
        )).catch((e) => e);
        const res = fakeResponse();
        expect(answerNeedsVauPlace(res, needs)).toBe(true);
        expect(res.statusCode).toBe(503);
        expect(res.body).toEqual({ error: UPDATE_NEEDS_VAU_PLACE_MESSAGE, needsVauPlace: true, ownWords: true });
    });
});
