/**
 * What is not on vau.place yet is unknown, never 0, when this device's Journal state
 * can't be read (`journal_cache/unsent.js`), so Settings never claims that everything is
 * safe on vau.place then.
 */

const { unsentJournalBytes } = require("../src/generators/incremental_graph/journal_cache");
const { stringToJournalText } = require("../src/generators/incremental_graph/database");

/** A live replica whose Journal holds `stateText` as its writer state and no rows. @param {string | undefined} stateText */
function databaseWithState(stateText) {
    const journal = {
        get: async () => (stateText === undefined ? undefined : stringToJournalText(stateText)),
        entries: async function* () { /* no rows */ },
    };
    return {
        currentReplicaName: () => "x",
        schemaStorageForReplica: () => ({ journal }),
        getFingerprint: () => "abcdefghijkl",
    };
}

const TRANSPORT = { store: { readPublished: async () => undefined } };

/** @param {*} db */
function accessTo(db) {
    return async (procedure) => await procedure(db);
}

describe("the unsent count", () => {
    test("is unknown when the writer state does not read", async () => {
        expect(await unsentJournalBytes({}, accessTo(databaseWithState("{not json")), TRANSPORT)).toBeUndefined();
    });

    test("is 0 when nothing was written yet, and when there is no database", async () => {
        expect(await unsentJournalBytes({}, accessTo(databaseWithState(undefined)), TRANSPORT)).toBe(0);
        expect(await unsentJournalBytes({}, async () => undefined, TRANSPORT)).toBe(0);
    });
});
