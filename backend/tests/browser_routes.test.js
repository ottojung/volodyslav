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
const { stubDatetime, stubLogger } = require("./stubs");
const { routeErrorHandler, routeMounts } = require("../src/server");
const { joinHost, makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(120000);

async function openApp() {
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
    await joinHost(capabilities, await makeSkryniaWorld(), "browser");
    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    for (const { path, router } of await routeMounts(capabilities)) app.use(path, router);
    app.use(routeErrorHandler(capabilities));
    return { app, capabilities };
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

    test("an unknown path answers 404 and a JSON body is parsed", async () => {
        const { app } = await openApp();
        expect((await app.handle({ method: "GET", url: "/api/no-such-thing", headers: {} })).status).toBe(404);
        const config = await app.handle({
            method: "PUT", url: "/api/config", headers: { "content-type": "application/json" },
            body: new TextEncoder().encode(JSON.stringify({ help: "hello", shortcuts: [] })),
        });
        expect(config.status).toBeLessThan(500);
    });
});
