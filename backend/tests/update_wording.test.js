/**
 * An update that needs vau.place while it cannot be reached says so in the update's own
 * words (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset").
 */

const { UPDATE_NEEDS_VAU_PLACE_MESSAGE, withUpdateWording } = require("../src/generators/interface/update_wording");
const { isNeedsVauPlaceError, makeMissingDataError, makeNeedsVauPlaceError } = require("../src/missing_data");

describe("an update's refusal for want of vau.place", () => {
    test("keeps what was missing and gives the update's words", async () => {
        const missing = makeMissingDataError("values/abc", "a".repeat(64), "journal");
        const refused = makeNeedsVauPlaceError(missing);
        /** @type {unknown} */
        let error = undefined;
        try {
            await withUpdateWording(async () => { throw refused; });
        } catch (caught) {
            error = caught;
        }
        if (!isNeedsVauPlaceError(error)) throw new Error("expected a NeedsVauPlaceError");
        expect(error.message).toBe(UPDATE_NEEDS_VAU_PLACE_MESSAGE);
        expect(error.missing).toBe(missing);
        expect(error.cause).toBe(refused);
    });

    test("passes any other error and any result through", async () => {
        const other = new Error("something else");
        await expect(withUpdateWording(async () => { throw other; })).rejects.toBe(other);
        expect(await withUpdateWording(async () => 7)).toBe(7);
    });
});
