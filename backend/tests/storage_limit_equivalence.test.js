/**
 * Dropping changes nothing but where bytes are kept
 * (`docs/specs/skrynia-local-storage-limit.md`, "Why losing the cache folder loses
 * nothing"): the same scenario of entries, edits, photos and synchronizations between
 * two browser engines, run once with no limit and once with a limit so small that every
 * drop pass drops everything it may, ends with the same values, the same Journal
 * records, the same published objects and the same photo bytes.
 *
 * The scenario is `storage_limit_scenario.js`.
 */

// Node's Level loads before `fs` is replaced, as the browser build loads browser-level.
require("level");

jest.doMock("fs", () => require("../src/browser/shims/fs"));
jest.doMock("express", () => require("../src/browser/shims/express"));
jest.doMock("multer", () => require("../src/browser/shims/multer"));

const { A_NOTES, B_NOTES, PHOTO_3, scenario } = require("./storage_limit_scenario");

jest.setTimeout(1800000);

describe("a small storage limit", () => {
    test("leaves values, Journal records, published objects and photos exactly as with no limit", async () => {
        const unlimited = await scenario(undefined);
        const limited = await scenario(1);
        const dropped = (/** @type {'value' | 'journal' | 'media'} */ kind) =>
            limited.passes.reduce((sum, pass) => sum + (pass?.dropped[kind].count ?? 0), 0);
        // The passes dropped values, Journal runs and photos, several times over.
        expect(dropped("value")).toBeGreaterThan(A_NOTES.length);
        expect(dropped("journal")).toBeGreaterThan(0);
        expect(dropped("media")).toBeGreaterThan(2);
        expect(limited.passes.every((pass) => pass?.stopped === "nothing-left")).toBe(true);

        expect(Object.keys(limited.view.a.values)).toHaveLength(2 * (A_NOTES.length + B_NOTES.length));
        expect(limited.view.a.photos[PHOTO_3]?.startsWith("200 ")).toBe(true);
        expect(limited.view).toEqual(unlimited.view);
        expect(limited.published).toEqual(unlimited.published);
    });
});
