const request = require("supertest");
const expressApp = require("../src/express_app");
const { addRoutes } = require("../src/server");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubEnvironment,
    stubLogger,
    stubDatetime,
    stubEventLogRepository,
} = require("./stubs");

async function makeTestApp() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    await stubEventLogRepository(capabilities);
    const app = expressApp.make();
    capabilities.logger.enableHttpCallsLogging(app);
    await addRoutes(capabilities, app);
    return { app, capabilities };
}

/**
 * @param {*} app
 * @param {string} rawInput
 * @returns {Promise<string>} The new entry's id.
 */
async function createEntry(app, rawInput) {
    const res = await request(app)
        .post("/api/entries")
        .send({ rawInput, clientTimezone: "UTC" })
        .set("Content-Type", "application/json");
    expect(res.statusCode).toBe(201);
    return res.body.entry.id;
}

describe("deleted entries and POST /api/entries/restore", () => {
    it("lists a deleted entry only in the deleted list, and restore brings it back", async () => {
        const { app } = await makeTestApp();
        const keptId = await createEntry(app, "food - kept");
        const goneId = await createEntry(app, "food - gone");

        expect((await request(app).delete(`/api/entries?id=${goneId}`)).statusCode).toBe(200);

        const live = await request(app).get("/api/entries");
        expect(live.body.results.map((e) => e.id)).toEqual([keptId]);

        const deleted = await request(app).get("/api/entries?deleted=true");
        expect(deleted.statusCode).toBe(200);
        expect(deleted.body.results.map((e) => e.id)).toEqual([goneId]);

        expect((await request(app).get(`/api/entries/${goneId}`)).statusCode).toBe(404);
        expect(
            (await request(app).get(`/api/entries/${goneId}/additional-properties`)).statusCode
        ).toBe(404);

        const restore = await request(app).post(`/api/entries/restore?id=${goneId}`);
        expect(restore.statusCode).toBe(200);
        expect(restore.body.success).toBe(true);

        const after = await request(app).get("/api/entries");
        expect(after.body.results.map((e) => e.id).sort()).toEqual([keptId, goneId].sort());
        const deletedAfter = await request(app).get("/api/entries?deleted=true");
        expect(deletedAfter.body.results).toEqual([]);
        expect((await request(app).get(`/api/entries/${goneId}`)).statusCode).toBe(200);
    });

    it("returns 404 when deleting an entry that is already deleted", async () => {
        const { app } = await makeTestApp();
        const id = await createEntry(app, "food - twice");
        expect((await request(app).delete(`/api/entries?id=${id}`)).statusCode).toBe(200);
        const again = await request(app).delete(`/api/entries?id=${id}`);
        expect(again.statusCode).toBe(404);
        expect(again.body.error).toBe("Entry not found");
    });

    it("returns 404 when restoring an entry that is not deleted", async () => {
        const { app } = await makeTestApp();
        const id = await createEntry(app, "food - live");
        const res = await request(app).post(`/api/entries/restore?id=${id}`);
        expect(res.statusCode).toBe(404);
        expect(res.body.error).toBe("Deleted entry not found");

        const missing = await request(app).post("/api/entries/restore?id=nonexistent");
        expect(missing.statusCode).toBe(404);
    });

    it("returns 400 when the restore id is missing", async () => {
        const { app } = await makeTestApp();
        const res = await request(app).post("/api/entries/restore");
        expect(res.statusCode).toBe(400);
        expect(res.body.error).toMatch(/id/);
    });

    it("pages and searches the deleted list", async () => {
        const { app } = await makeTestApp();
        const ids = [];
        for (const text of ["food - one", "food - two", "sleep - three"]) {
            ids.push(await createEntry(app, text));
        }
        for (const id of ids) {
            expect((await request(app).delete(`/api/entries?id=${id}`)).statusCode).toBe(200);
        }

        const first = await request(app).get("/api/entries?deleted=true&limit=2");
        expect(first.body.results).toHaveLength(2);
        expect(first.body.next).toContain("deleted=true");
        expect(first.body.next).toContain("page=2");

        const second = await request(app).get("/api/entries?deleted=true&limit=2&page=2");
        expect(second.body.results).toHaveLength(1);
        expect(second.body.next).toBeNull();
        const seen = [...first.body.results, ...second.body.results].map((e) => e.id);
        expect(seen.sort()).toEqual([...ids].sort());

        const searched = await request(app).get("/api/entries?deleted=true&search=sleep");
        expect(searched.body.results.map((e) => e.id)).toEqual([ids[2]]);
    });
});
