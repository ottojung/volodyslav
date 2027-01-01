/**
 * Which assets paths name a media item (`docs/specs/skrynia-media.md`): a filename
 * whose decoded form holds `/` or `\` names none, so it is never fetched from vau.place
 * or written outside its event's folder, and a path that is not valid percent-encoding
 * is answered 400 by the assets route.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { skryniaSync } = require("../src/generators/incremental_graph");
const { makeSkryniaWorld } = require("./skrynia_helpers");
const { openBrowser, requestAsset } = require("./storage_limit_helpers");

jest.setTimeout(120000);

describe("the media item an assets path names", () => {
    test.each([
        ["/2024-01/01/e1/photo.jpg", { month: "2024-01", day: "01", eventId: "e1", filename: "photo.jpg" }],
        ["/2024-01/01/e1/a%20b.jpg", { month: "2024-01", day: "01", eventId: "e1", filename: "a b.jpg" }],
        ["/2024-01/01/e1/..%2F..%2Fx", undefined],
        ["/2024-01/01/e1/..%5C..%5Cx", undefined],
        ["/2024-01/01/e1/a%2Fb.jpg", undefined],
        ["/2024-01/01/e1/%E0%A4%A", undefined],
        ["/2024-01/01/e1/..", undefined],
    ])("%s", (relativePath, expected) => {
        expect(skryniaSync.mediaItemOfPath(relativePath)).toEqual(expected);
    });
});

describe("the assets route", () => {
    test("answers 400 for a path that is not valid percent-encoding", async () => {
        const world = await makeSkryniaWorld();
        const engine = await openBrowser(world, "a", 3100);
        // The path reaches the route as it was sent, in the browser as in Node.
        const response = await requestAsset(engine, "2024-01/01/e1/%E0%A4%A");
        expect(response.status).toBe(400);
        // Encoded properly, the same characters are an ordinary file name, which no device has.
        const named = await requestAsset(engine, "2024-01/01/e1/%25E0%25A4%25A");
        expect(named.status).toBe(404);
    });
});
