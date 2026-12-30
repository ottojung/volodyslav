/**
 * What the Sync page says when synchronization fails: devices at another version in
 * plain words, the technical text in the details (`sync/index.js`).
 */

const { makeSyncErrorResponse } = require("../src/sync");
const { SyncMergeAggregateError } = require("../src/generators/incremental_graph/database");

const PLAIN = "This device and phone run different versions of Volodyslav; they sync again once both have updated.";
const TECHNICAL = "Incompatible Journal state (expected v-b, found v-a): the held source snapshot declares a different database version than the receiver";

/** A failure as `synchronizeAll` wraps the generators' one. @param {unknown} cause */
function wrapped(cause) {
    const inner = new Error(`Generators database sync failed: ${String(cause)}`);
    inner.name = "GeneratorsSyncError";
    inner.cause = cause;
    return inner;
}

describe("makeSyncErrorResponse", () => {
    test("says in plain words that a device runs another version, and keeps the technical text in the details", () => {
        const response = makeSyncErrorResponse(wrapped(new SyncMergeAggregateError([{ hostname: "aaaa", message: TECHNICAL, plain: PLAIN }])));
        expect(response.message).toBe(PLAIN);
        expect(JSON.stringify(response.details)).toContain("declares a different database version");
    });

    test("names each such device once, and says when something else failed too", () => {
        const failures = [
            { hostname: "aaaa", message: TECHNICAL, plain: PLAIN },
            { hostname: "bbbb", message: "a segment is missing" },
        ];
        expect(makeSyncErrorResponse(wrapped(new SyncMergeAggregateError(failures))).message)
            .toBe(PLAIN + "\nSomething else failed too; see the details.");
    });

    test("keeps the technical text where no failure has plain words", () => {
        const response = makeSyncErrorResponse(wrapped(new SyncMergeAggregateError([{ hostname: "aaaa", message: TECHNICAL }])));
        expect(response.message).toMatch(/^Sync failed: Generators database sync failed/);
    });
});
