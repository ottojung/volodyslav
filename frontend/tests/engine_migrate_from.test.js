/**
 * The versions an engine migrates from (`src/engine/migrate_from.js`): only those its
 * own version is provably newer than, whatever the starter lists.
 */

import { migrateFromOf } from "../src/engine/migrate_from.js";

const OWN = "v0.1.0-20-gbbbbbbb";

describe("the versions an engine migrates from", () => {
    test("are the listed versions its own is provably newer than", () => {
        expect(migrateFromOf(["v0.1.0-10-gaaaaaaa"], OWN)).toEqual(["v0.1.0-10-gaaaaaaa"]);
        expect(migrateFromOf(["v0.0.9-500-gaaaaaaa", "v0.1.0-19-gaaaaaaa"], OWN)).toEqual(["v0.0.9-500-gaaaaaaa", "v0.1.0-19-gaaaaaaa"]);
    });

    test("leave out a newer version, its own, and one of no known order", () => {
        expect(migrateFromOf(["v0.1.0-30-gccccccc", OWN, "journal-production-ready", "v0.1.0-20-gbbbbbbb-dirty"], OWN)).toEqual([]);
        expect(migrateFromOf(["v0.1.0-10-gaaaaaaa"], "milestone")).toEqual([]);
    });

    test("are none for a list that is no list of names", () => {
        expect(migrateFromOf(undefined, OWN)).toEqual([]);
        expect(migrateFromOf("v0.1.0-10-gaaaaaaa", OWN)).toEqual([]);
        expect(migrateFromOf([5, null, "v0.1.0-10-gaaaaaaa"], OWN)).toEqual(["v0.1.0-10-gaaaaaaa"]);
    });
});
