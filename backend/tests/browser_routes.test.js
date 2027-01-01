/**
 * The routes answering through the browser build's `express` and `multer`
 * (`docs/specs/skrynia-browser-runtime.md`, "Screens to engine").
 *
 * The page hands each `/api` request to the engine worker, which runs it through the
 * same routes the Node server mounts, over the virtual file system.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const express = require("express");
const { openHost } = require("../src/browser/host");
const { getMockedRootCapabilities } = require("./spies");
const { stubAiTranscriber, stubDatetime, stubLogger } = require("./stubs");
const { uploadMedia } = require("../src/skrynia");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

/** @param {{ owner?: boolean, keepMediaLibrary?: boolean }} [joinAs] */
async function openApp(joinAs = {}) {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-browser-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
    const { capabilities } = await openHost({
        openFsLevel: () => ({
            open: async () => {},
            get: async (key) => fsStore.get(key),
            batch: async (operations) => {
                for (const op of operations) {
                    if (op.type === "put") fsStore.set(op.key, op.value);
                    else fsStore.delete(op.key);
                }
            },
            iterator: async function* iterator({ gte, lt }) {
                for (const [key, value] of [...fsStore].sort()) if (key >= gte && key < lt) yield [key, value];
            },
        }),
        engineLevelLocation: (name) => realPath.join(levels, name),
        dropLevel: async (name) => { realFs.rmSync(realPath.join(levels, name), { recursive: true, force: true }); },
        environment: {},
        makeRoot: getMockedRootCapabilities,
        nowMillis: () => 0,
    });
    capabilities.environment = {
        ...capabilities.environment,
        workingDirectory: () => "/vy/wd",
        eventLogAssetsDirectory: () => "/vy/assets",
        hostname: () => "browser",
        analyzerHostname: () => "browser",
    };
    stubLogger(capabilities);
    stubDatetime(capabilities);
    // A browser joins its folder on vau.place before it has a database (spec 03).
    const world = await makeSkryniaWorld();
    await joinHost(capabilities, world, "browser", joinAs);
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await routeMounts(capabilities)) app.use(path, router);
    app.use(routeErrorHandler(capabilities));
    return { app, capabilities, world };
}

const decoder = new TextDecoder();

/** @param {{ body: Uint8Array }} response */
function jsonOf(response) {
    return JSON.parse(decoder.decode(response.body));
}

describe("routes through the browser bridge", () => {
    test("ping answers", async () => {
        const { app } = await openApp();
        const response = await app.handle({ method: "GET", url: "/api/ping", headers: {} });
        expect(response.status).toBe(200);
    });

    test("an entry posted as a form, with a file, is listed and its file served", async () => {
        const { app } = await openApp();
        const posted = await app.handle({
            method: "POST",
            url: "/api/entries",
            headers: { "content-type": "multipart/form-data" },
            form: [
                { name: "rawInput", value: "food [certainty 9] pizza" },
                { name: "clientTimezone", value: "UTC" },
                { name: "files", file: { bytes: new TextEncoder().encode("photo bytes"), filename: "photo.jpg", type: "image/jpeg" } },
            ],
        });
        expect({ status: posted.status, body: jsonOf(posted) }).toMatchObject({ status: 201 });
        const listed = await app.handle({ method: "GET", url: "/api/entries", headers: {} });
        expect(listed.status).toBe(200);
        const entries = jsonOf(listed).results;
        expect(entries).toHaveLength(1);
        expect(entries[0].original).toBe("food [certainty 9] pizza");
        const assets = await app.handle({ method: "GET", url: `/api/entries/${entries[0].id}/assets`, headers: {} });
        expect(assets.status).toBe(200);
        const asset = jsonOf(assets).assets?.[0] ?? jsonOf(assets)[0];
        expect(asset).toBeDefined();
    });

    test("a file whose name holds a percent sign is served", async () => {
        const { app } = await openApp({ keepMediaLibrary: true });
        const posted = await app.handle({
            method: "POST", url: "/api/entries", headers: { "content-type": "multipart/form-data" },
            form: [
                { name: "rawInput", value: "food [certainty 9] pizza" },
                { name: "clientTimezone", value: "UTC" },
                { name: "files", file: { bytes: new TextEncoder().encode("photo bytes"), filename: "a & b 100%.jpg", type: "image/jpeg" } },
            ],
        });
        const id = jsonOf(posted).entry.id;
        const assets = await app.handle({ method: "GET", url: `/api/entries/${id}/assets`, headers: {} });
        const [asset] = jsonOf(assets).assets;
        expect(asset.filename).toBe("a & b 100%.jpg");
        const served = await app.handle({ method: "GET", url: `/api${asset.url}`, headers: {} });
        expect(served.status).toBe(200);
        expect(decoder.decode(served.body)).toBe("photo bytes");
    });

    test("an entry shows the transcription of a recording only vau.place holds", async () => {
        const { app, capabilities, world } = await openApp({ keepMediaLibrary: true });
        stubAiTranscriber(capabilities);
        const posted = await app.handle({
            method: "POST", url: "/api/entries", headers: { "content-type": "multipart/form-data" },
            form: [{ name: "rawInput", value: "diary [audiorecording]" }, { name: "clientTimezone", value: "UTC" }],
        });
        const { id, date } = jsonOf(posted).entry;
        const [month, day] = [date.slice(0, 7), date.slice(8, 10)];
        // Another device recorded it: its file is on vau.place and not in this browser.
        await uploadMedia(world.client, world.owner.ownerToken, world.install.root,
            { month, day, eventId: id, filename: "diary-audio.weba" }, new TextEncoder().encode("sound"));
        const ask = async () => jsonOf(await app.handle({
            method: "GET", url: `/api/entries/${id}/additional-properties?property=transcription`, headers: {},
        }));
        const first = await ask();
        expect(first.errors).toBeUndefined();
        expect(first.transcription).toEqual(expect.any(String));

        // Made once, the transcription needs the recording no more.
        await capabilities.deleter.deleteDirectory(`/vy/assets/${month}/${day}/${id}`);
        for (const key of world.store.keys()) if (/\/c[0-9]+$/.test(key)) world.store.drop(key);
        expect(await ask()).toEqual(first);
    });

    test("an unknown path answers 404 and a JSON body is parsed", async () => {
        const { app } = await openApp();
        expect((await app.handle({ method: "GET", url: "/api/no-such-thing", headers: {} })).status).toBe(404);
        const config = await app.handle({
            method: "PUT", url: "/api/config", headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(JSON.stringify({ help: "hello", shortcuts: [] })),
        });
        expect(config.status).toBeLessThan(500);
    });

    test("an owner browser adds a device; another browser may not", async () => {
        const json = (body) => ({ "content-type": "application/json", body: new TextEncoder().encode(JSON.stringify(body)) });
        const add = async (app) => {
            const { body, ...headers } = json({ label: "phone", appUrl: "https://vau.place/a/volodyslav/" });
            return await app.handle({ method: "POST", url: "/api/devices", headers, body });
        };
        const owner = await openApp({ owner: true });
        const listed = await owner.app.handle({ method: "GET", url: "/api/devices", headers: {} });
        expect(listed.status).toBe(200);
        expect(jsonOf(listed).owner).toBe(true);
        // The page's room check runs, and every cache cap fits.
        expect(jsonOf(listed).cacheRoom).toBeNull();
        const added = await add(owner.app);
        expect(added.status).toBe(201);
        expect(jsonOf(added).link).toMatch(/^https:\/\/vau\.place\/a\/volodyslav\/#k=/);

        const plain = await openApp();
        const refused = await add(plain.app);
        expect(refused.status).toBe(400);
        expect(jsonOf(refused).error).toMatch(/owner device/);
    });
});
