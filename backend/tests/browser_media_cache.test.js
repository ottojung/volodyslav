/**
 * A browser's photos and recordings as a cache of vau.place
 * (`docs/specs/skrynia-local-storage-limit.md`, "Media"): once a file's manifest is on
 * vau.place, its contents may be dropped and its entry kept. A directory scan and a
 * `stat` see the same file, the byte count goes down by its size, a read of its contents
 * throws `MissingDataError`, and its contents come back from the asset objects: for a
 * graph operation through the pull loop, for an element request through the assets
 * route, which offline answers that it needs vau.place.
 *
 * Every engine module is loaded with `fs`, `express` and `multer` resolved to the browser
 * shims, as the browser build does.
 */

const realFs = require("fs");
const realPath = require("path");
const os = require("os");
const nodeCrypto = require("crypto");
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
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, mergeOfNodeDefs, skryniaSync, valueCache, browserStorage } = require("../src/generators/incremental_graph");
const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { isMissingDataError } = require("../src/missing_data");
const { GrantTransportError } = require("../src/skrynia/errors");
const { fromMinutes } = require("../src/datetime/duration");
const { joinHost, makeSkryniaWorld, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(300000);

const EVENT_DIR = "2027-01/05/e1";
const PHOTO = `${EVENT_DIR}/photo.jpg`;

/** @param {number} size @param {number} seed */
function bytesOf(size, seed) {
    return new Uint8Array(size).map((_, i) => (i * 31 + seed) % 251);
}

const NODE_DEFS = [{
    output: "leaf(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: "leaf " + String(b[0]) }),
    isDeterministic: false, hasSideEffects: false,
}];

async function openBrowser() {
    const levels = realFs.mkdtempSync(realPath.join(os.tmpdir(), "vy-browser-"));
    /** @type {Map<string, Uint8Array>} */
    const fsStore = new Map();
    const { capabilities, vfs } = await openHost({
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
    await joinHost(capabilities, await makeSkryniaWorld(), "browser", { keepMediaLibrary: true });
    const app = express();
    app.use(express.json());
    for (const { path, router } of await routeMounts(capabilities)) app.use(path, router);
    app.use(routeErrorHandler(capabilities));
    const online = capabilities.grantTransport;
    return {
        capabilities, vfs, app,
        goOffline: () => { capabilities.grantTransport = { post: jest.fn().mockRejectedValue(new GrantTransportError("offline")), reachable: () => false }; },
        goOnline: () => { capabilities.grantTransport = online; },
    };
}

/** Write a capture into the browser's assets directory. */
async function capture(browser, relative, bytes) {
    await browser.vfs.promises.mkdir(realPath.posix.dirname("/vy/assets/" + relative), { recursive: true });
    await browser.vfs.promises.writeFile("/vy/assets/" + relative, bytes);
}

/**
 * Start the database with `nodeDefs` and synchronize, which uploads every media file
 * first.
 */
async function sync(browser, nodeDefs = NODE_DEFS, [head, args] = ["leaf", ["a"]]) {
    const db = await getRootDatabase(browser.capabilities);
    try {
        await (await createIncrementalGraph(browser.capabilities, db, nodeDefs)).pull(head, args);
    } finally {
        await db.close();
    }
    browser.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(browser.capabilities, skryniaSyncOptions(mergeOfNodeDefs(nodeDefs)));
}

const ITEM = { month: "2027-01", day: "05", eventId: "e1", filename: "photo.jpg" };

describe("a browser's photo whose contents are dropped", () => {
    test("keeps its entry, counts nothing, reads as MissingDataError and comes back identical", async () => {
        const browser = await openBrowser();
        const photo = bytesOf(50000, 3);
        await capture(browser, PHOTO, photo);
        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO))
            .toMatchObject({ status: "refused", reason: expect.stringContaining("not on vau.place yet") });

        await sync(browser);
        const before = await browser.vfs.promises.stat("/vy/assets/" + PHOTO);
        const listing = await browser.vfs.promises.readdir("/vy/assets/" + EVENT_DIR);
        const usage = await browserStorage.storedBytesUsage(browser.capabilities);
        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO)).toEqual({ status: "dropped" });

        const after = await browser.vfs.promises.stat("/vy/assets/" + PHOTO);
        expect({ size: after.size, mtimeMs: after.mtimeMs }).toEqual({ size: before.size, mtimeMs: before.mtimeMs });
        expect(await browser.vfs.promises.readdir("/vy/assets/" + EVENT_DIR)).toEqual(listing);
        const dropped = await browserStorage.storedBytesUsage(browser.capabilities);
        expect(usage.fileBytes - dropped.fileBytes).toBe(photo.length);
        expect(usage.storedBytes - dropped.storedBytes).toBe(photo.length);
        expect(dropped.storedBytes).toBe(dropped.databaseBytes + dropped.fileBytes);
        const error = await browser.capabilities.mediaLibrary.read(ITEM).catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
        expect(error).toMatchObject({ item: "media", key: "/vy/assets/" + PHOTO });
        expect(error.sha256).toBe(nodeCrypto.createHash("sha256").update(photo).digest("hex"));
        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO))
            .toMatchObject({ status: "refused", reason: expect.stringContaining("dropped already") });

        expect(await valueCache.fetchMediaContents(browser.capabilities, "/vy/assets/" + PHOTO)).toBe("fetched");
        expect(await browser.capabilities.mediaLibrary.read(ITEM)).toEqual(photo);
        expect((await browser.vfs.promises.stat("/vy/assets/" + PHOTO)).mtimeMs).toBe(before.mtimeMs);
        expect((await browserStorage.storedBytesUsage(browser.capabilities)).fileBytes).toBe(usage.fileBytes);
        expect(await valueCache.fetchMediaContents(browser.capabilities, "/vy/assets/" + PHOTO)).toBe("present");
    });

    test("is not dropped when the bytes held here are not the ones its manifest names", async () => {
        const browser = await openBrowser();
        await capture(browser, PHOTO, bytesOf(30000, 7));
        await sync(browser);
        // Written again after its upload: the marker stays, the manifest names the old bytes.
        const rewritten = bytesOf(30000, 8);
        await capture(browser, PHOTO, rewritten);
        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO))
            .toMatchObject({ status: "refused", reason: expect.stringContaining("not the ones on vau.place") });
        expect(await browser.capabilities.mediaLibrary.read(ITEM)).toEqual(rewritten);
    });

    test("an element request fetches it back online, and offline answers that it needs vau.place", async () => {
        const browser = await openBrowser();
        const photo = bytesOf(20000, 5);
        await capture(browser, PHOTO, photo);
        await sync(browser);
        const url = "/api/assets/" + PHOTO;
        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO)).toEqual({ status: "dropped" });

        const served = await browser.app.handle({ method: "GET", url, headers: {} });
        expect(served.status).toBe(200);
        expect(new Uint8Array(served.body)).toEqual(photo);
        expect(browser.vfs.droppedContents("/vy/assets/" + PHOTO)).toBeUndefined();

        expect(await valueCache.dropMediaContents(browser.capabilities, PHOTO)).toEqual({ status: "dropped" });
        browser.goOffline();
        const offline = await browser.app.handle({ method: "GET", url, headers: {} });
        expect(offline.status).toBe(503);
        expect(JSON.parse(new TextDecoder().decode(offline.body))).toMatchObject({ needsVauPlace: true });
        expect(browser.capabilities.grantTransport.post).not.toHaveBeenCalled();

        // vau.place does not answer, though the browser thinks it is online.
        browser.capabilities.grantTransport = { post: jest.fn().mockRejectedValue(new GrantTransportError("reset")) };
        expect((await browser.app.handle({ method: "GET", url, headers: {} })).status).toBe(503);
        expect(browser.vfs.droppedContents("/vy/assets/" + PHOTO)).toBeDefined();

        browser.goOnline();
        expect((await browser.app.handle({ method: "GET", url, headers: {} })).status).toBe(200);
    });
});

describe("dropped recordings and the graph", () => {
    const SERIALIZED_EVENT = {
        id: "e1", date: "2027-01-05T12:00:00.000Z", original: "diary", input: "diary", modifiers: {},
        type: "diary", description: "", creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "h" },
    };

    function nodeOf(capabilities, output) {
        const node = createDefaultGraphDefinition(capabilities).find((candidate) => candidate.output === output);
        if (node === undefined) throw new Error("no node " + output);
        return node;
    }

    test("an unsynced recording is refused; event_audios_list sees the same files after every one is dropped", async () => {
        const browser = await openBrowser();
        await capture(browser, `${EVENT_DIR}/diary-audio.webm`, bytesOf(9000, 1));
        await capture(browser, `${EVENT_DIR}/second.mp3`, bytesOf(7000, 2));
        await capture(browser, PHOTO, bytesOf(6000, 4));
        await sync(browser);
        await capture(browser, `${EVENT_DIR}/later.ogg`, bytesOf(5000, 6));
        const list = () => nodeOf(browser.capabilities, "event_audios_list(e)")
            .computor([{ type: "event", value: SERIALIZED_EVENT }], undefined, ["e1"]);
        const before = await list();
        expect(before.audioPaths).toEqual([`${EVENT_DIR}/diary-audio.webm`, `${EVENT_DIR}/later.ogg`, `${EVENT_DIR}/second.mp3`]);

        for (const name of ["diary-audio.webm", "second.mp3", "photo.jpg"]) {
            expect(await valueCache.dropMediaContents(browser.capabilities, `${EVENT_DIR}/${name}`)).toEqual({ status: "dropped" });
        }
        expect(await valueCache.dropMediaContents(browser.capabilities, `${EVENT_DIR}/later.ogg`))
            .toMatchObject({ status: "refused", reason: expect.stringContaining("not on vau.place yet") });
        expect(await list()).toEqual(before);
    });

    test("a transcription over a dropped recording fetches it before the AI call and calls the AI once", async () => {
        const browser = await openBrowser();
        const recording = bytesOf(30000, 9);
        const relative = `${EVENT_DIR}/diary-audio.webm`;
        await capture(browser, relative, recording);
        const definitions = createDefaultGraphDefinition(browser.capabilities);
        await sync(browser, definitions, ["all_events", []]);
        expect(await valueCache.dropMediaContents(browser.capabilities, relative)).toEqual({ status: "dropped" });

        /** @type {Array<Uint8Array>} */
        const heard = [];
        browser.capabilities.aiTranscription = {
            transcribeStream: jest.fn(async (stream) => { heard.push(await stream.bytes()); return "hello"; }),
            getTranscriberInfo: jest.fn().mockReturnValue({ name: "test-transcriber", creator: "test" }),
        };
        const db = await getRootDatabase(browser.capabilities);
        try {
            const graph = await createIncrementalGraph(
                browser.capabilities, db, definitions, valueCache.makeMissingDataSource(browser.capabilities, db)
            );
            const value = await graph.pull("transcription", [relative]);
            expect(value.value.text).toBe("hello");
        } finally {
            await db.close();
        }
        expect(browser.capabilities.aiTranscription.transcribeStream).toHaveBeenCalledTimes(1);
        expect(heard).toEqual([recording]);
        expect(browser.vfs.droppedContents("/vy/assets/" + relative)).toBeUndefined();
    });
});
