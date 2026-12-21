/**
 * The process's in-memory retained state is handed out only for the cut it describes.
 *
 * `journal_store/retained_registry.js` keys each copy by the database fingerprint, the
 * replica, the version and graph scheme, the committed writer state and the persisted
 * shard integrity. A copy taken under any other value of any of them would let a
 * publication write shard changes from a state that is not the one on disk.
 */

const {
    keepRetainedState,
    takeRetainedState,
} = require("../src/generators/incremental_graph/journal_store");

/** @returns {any} A stand-in retained state with the integrity it would persist. */
function retainedStandIn() {
    return { shardDigests: new Map([["n", "d"]]), shardAccumulator: "a".repeat(64) };
}

const INTEGRITY = JSON.stringify([1, "a".repeat(64)]);
const KEY = ["fingerprintaaaaa", "x", "scope", "committed"];

describe("retained-state registry", () => {
    test("hands out a copy only for the cut it was kept under, and only once", () => {
        const retained = retainedStandIn();
        keepRetainedState(KEY[0], KEY[1], KEY[2], KEY[3], retained);
        expect(takeRetainedState(KEY[0], KEY[1], KEY[2], KEY[3], INTEGRITY)).toBe(retained);
        expect(takeRetainedState(KEY[0], KEY[1], KEY[2], KEY[3], INTEGRITY)).toBeUndefined();
    });

    /** @type {Array<[string, Array<string | undefined>]>} */
    const mismatches = [
        ["another replica", [KEY[0], "y", KEY[2], KEY[3], INTEGRITY]],
        ["another version or graph scheme", [KEY[0], KEY[1], "another scope", KEY[3], INTEGRITY]],
        ["another committed writer state", [KEY[0], KEY[1], KEY[2], "another committed state", INTEGRITY]],
        ["another persisted shard integrity", [KEY[0], KEY[1], KEY[2], KEY[3], JSON.stringify([2, "b".repeat(64)])]],
        ["no persisted shard integrity", [KEY[0], KEY[1], KEY[2], KEY[3], undefined]],
    ];
    for (const [description, request] of mismatches) {
        test(`refuses the copy for ${description}, and drops it`, () => {
            keepRetainedState(KEY[0], KEY[1], KEY[2], KEY[3], retainedStandIn());
            expect(takeRetainedState(String(request[0]), String(request[1]), String(request[2]), String(request[3]), request[4])).toBeUndefined();
            expect(takeRetainedState(KEY[0], KEY[1], KEY[2], KEY[3], INTEGRITY)).toBeUndefined();
        });
    }
});
