/**
 * A drop pass, and reading a dropped item back, when vau.place answers with something
 * other than success (`docs/specs/skrynia-local-storage-limit.md`, "When things go
 * wrong"): a damaged media manifest keeps that file and lets the pass go on; a busy
 * service is unreachable, not a refused token; a refused token stops the pass as
 * refused; and a busy service on a read-back says the item needs vau.place.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { browserStorage, isNeedsVauPlaceError, skryniaSync, storageLimit } = require("../src/generators/incremental_graph");
const skrynia = require("../src/skrynia");
const { decodeFrame, encodeFrame, PROTOCOL_VERSION } = require("../src/skrynia/frame");
const { fromDays } = require("../src/datetime/duration");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const {
    KEPT_LOCAL, bytesOf, capture, dropPass, openBrowser, requestAsset, sync, switchTo, withGraph,
} = require("./storage_limit_helpers");

jest.setTimeout(600000);

const NODE_DEFS = [{
    output: "note(x)", inputs: [],
    computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]) + ":" + "n".repeat(6000) }),
    isDeterministic: false, hasSideEffects: false,
}];
const NOTES = ["s0", "s1", "s2", "s3"];
const PHOTO = "2024-01/01/e1/old.jpg";
const PHOTO_ITEM = { month: "2024-01", day: "01", eventId: "e1", filename: "old.jpg" };

/** @param {*} engine @param {Array<string>} names */
async function readNotes(engine, names) {
    await withGraph(engine, NODE_DEFS, async (graph) => { for (const name of names) await graph.pull("note", [name]); });
}

/** A browser with a big photo and a few values, all synced, two days later. @param {number} seed */
async function syncedBrowser(seed) {
    const world = await makeSkryniaWorld();
    const engine = await openBrowser(world, "a", seed);
    await capture(engine, PHOTO, bytesOf(300000, 1));
    await readNotes(engine, NOTES);
    await sync(engine);
    engine.capabilities.datetime.advanceByDuration(fromDays(2));
    switchTo(engine);
    const { store, settings } = await skryniaSync.openJoinedTransport(engine.capabilities);
    await store.close();
    return { world, engine, root: settings.root };
}

/**
 * Make vau.place answer the error `pick` names for a request, and pass every other
 * request on. Every `busy` retry of the client waits no time.
 * @param {*} world
 * @param {*} engine
 * @param {(header: Record<string, unknown>) => string | undefined} pick
 */
function answering(world, engine, pick) {
    const inner = world.store.transport;
    jest.spyOn(engine.capabilities.sleeper, "sleep").mockResolvedValue(undefined);
    engine.capabilities.grantTransport = {
        post: async (/** @type {string} */ endpoint, /** @type {Uint8Array} */ body) => {
            const error = pick(decodeFrame(body.subarray(32)).header);
            if (error !== undefined) return encodeFrame({ v: PROTOCOL_VERSION, ok: false, error }, undefined);
            return await inner.post(endpoint, body);
        },
    };
}

/** @param {Record<string, unknown>} header @param {string} op @param {string} part */
function isOn(header, op, part) {
    return header.op === op && String(header.key).includes(part);
}

/** @param {*} engine */
function photoDropped(engine) {
    return engine.vfs.droppedContents("/vy/assets/" + PHOTO) !== undefined;
}

describe("a drop pass when vau.place answers with an error", () => {
    test("a damaged media manifest keeps that file, and the pass goes on with the values", async () => {
        const { world, engine, root } = await syncedBrowser(2100);
        const manifest = skrynia.mediaFolder(root, PHOTO_ITEM) + "/m";
        expect(world.store.peek(manifest)).toBeDefined();
        world.store.poke(manifest, "{x");
        const pass = await dropPass(engine, 1);
        expect(photoDropped(engine)).toBe(false);
        expect(pass.dropped.value.count).toBeGreaterThan(0);
        expect(pass.refused).toBeGreaterThan(0);
        expect(pass.stopped).toBe("nothing-left");
    });

    test("busy past the client's retries stops the pass as unreachable, not as a refused token", async () => {
        const { world, engine } = await syncedBrowser(2200);
        answering(world, engine, (header) => (isOn(header, "create", "/c/") ? "busy" : undefined));
        const pass = await dropPass(engine, 1);
        expect(pass.stopped).toBe("cache-unreachable");
        expect(pass.dropped.value.count).toBe(0);
    });

    test("a refused cache token stops the pass as refused", async () => {
        const { world, engine } = await syncedBrowser(2300);
        answering(world, engine, (header) => (isOn(header, "create", "/c/") ? "grant_not_found" : undefined));
        const pass = await dropPass(engine, 1);
        expect(pass.stopped).toBe("cache-refused");
    });
});

describe("a pull and a synchronization while a pass uploads", () => {
    test("open the transport store the pass holds, and all three finish", async () => {
        const { world, engine } = await syncedBrowser(2500);
        // A first pass drops values, so the pull below fetches them back.
        expect((await dropPass(engine, 1)).dropped.value.count).toBeGreaterThan(0);
        await readNotes(engine, ["t0", "t1", "t2"]);
        await sync(engine);
        engine.capabilities.datetime.advanceByDuration(fromDays(2));
        const inner = world.store.transport;
        /** @type {() => void} */
        let open = () => undefined;
        const gate = new Promise((resolve) => { open = () => resolve(undefined); });
        let held = false;
        engine.capabilities.grantTransport = {
            post: async (/** @type {string} */ endpoint, /** @type {Uint8Array} */ body) => {
                if (!held && isOn(decodeFrame(body.subarray(32)).header, "create", "/c/")) {
                    held = true;
                    await gate;
                }
                return await inner.post(endpoint, body);
            },
        };
        /** @type {unknown} */
        let ended = undefined;
        // Each step opens the live database and closes it again, so a synchronization can
        // open it during the upload here as it can in a browser, where IndexedDB takes
        // several connections; the transport store stays open for the whole pass.
        const access = browserStorage.liveDatabaseAccess(engine.capabilities);
        const pass = storageLimit.runDropPass(engine.capabilities, { limitBytes: 1, keptLocal: KEPT_LOCAL, access });
        pass.then((result) => { ended = result; }, (error) => { ended = error; });
        while (!held && ended === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
        expect({ held, ended }).toEqual({ held: true, ended: undefined });
        await readNotes(engine, NOTES);
        await sync(engine);
        expect(ended).toBeUndefined();
        open();
        expect((await pass).dropped.value.count).toBeGreaterThan(0);
    });
});

describe("reading a dropped item back while vau.place is busy", () => {
    test("a value and a photo each say they need vau.place", async () => {
        const { world, engine } = await syncedBrowser(2400);
        const pass = await dropPass(engine, 1);
        expect(pass.dropped.value.count).toBeGreaterThan(0);
        expect(photoDropped(engine)).toBe(true);
        answering(world, engine, (header) => (header.op === "get" ? "busy" : undefined));
        expect((await requestAsset(engine, PHOTO)).status).toBe(503);
        const read = await readNotes(engine, NOTES).then(() => undefined, (error) => error);
        expect(isNeedsVauPlaceError(read) ? "needs vau.place" : read).toBe("needs vau.place");
    });
});
