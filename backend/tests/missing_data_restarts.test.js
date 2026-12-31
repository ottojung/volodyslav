/**
 * An operation that meets a dropped value fetches it with no lock held and starts
 * again (`docs/specs/skrynia-local-storage-limit.md`, "Fetching without holding the
 * graph lock"): the restart loop on its own, with a source that only records.
 */

const { makeMissingDataError } = require("../src/generators/incremental_graph/database");
const {
    MISSING_DATA_RESTART_CAP,
    isMissingDataRestartsError,
    isNeedsVauPlaceError,
    withMissingDataRestarts,
} = require("../src/generators/incremental_graph/missing_data");
const { GrantUnknownOutcomeError } = require("../src/skrynia/errors");

const SHA = (n) => String(n).padStart(64, "0");

/** A source that records fetches and pins, reachable unless told otherwise. */
function recordingSource(options = {}) {
    const source = {
        online: options.online ?? true,
        fetched: [],
        pinned: new Map(),
        reachable: () => source.online,
        fetchValue: async (sha256) => {
            source.fetched.push(sha256);
            if (options.fail !== undefined) throw options.fail;
        },
        isUnreachable: (error) => error instanceof GrantUnknownOutcomeError,
        pin: (sha256) => {
            source.pinned.set(sha256, (source.pinned.get(sha256) ?? 0) + 1);
            return () => source.pinned.set(sha256, source.pinned.get(sha256) - 1);
        },
    };
    return source;
}

/** A procedure that throws `MissingDataError` for each hash in `missing` in turn, then answers. */
function failingThen(missing, answer = "done") {
    const attempts = { count: 0 };
    const procedure = async () => {
        const sha = missing[attempts.count];
        attempts.count += 1;
        if (sha !== undefined) throw makeMissingDataError("node-" + sha.slice(-2), sha, "value");
        return answer;
    };
    return { attempts, procedure };
}

describe("withMissingDataRestarts", () => {
    test("with no source it runs once and lets the error through", async () => {
        const { attempts, procedure } = failingThen([SHA(1)]);
        const error = await withMissingDataRestarts(undefined, procedure).catch((e) => e);
        expect(error.name).toBe("MissingDataError");
        expect(attempts.count).toBe(1);
    });

    test("it fetches each item met and starts again until an attempt meets nothing", async () => {
        const source = recordingSource();
        const { attempts, procedure } = failingThen([SHA(1), SHA(2), SHA(3)]);
        await expect(withMissingDataRestarts(source, procedure)).resolves.toBe("done");
        expect(source.fetched).toEqual([SHA(1), SHA(2), SHA(3)]);
        expect(attempts.count).toBe(4);
    });

    test("what it fetched stays pinned until the operation ends, then is let go", async () => {
        const source = recordingSource();
        /** @type {Array<number | undefined>} */
        const seenDuring = [];
        let first = true;
        const result = await withMissingDataRestarts(source, async () => {
            if (first) {
                first = false;
                throw makeMissingDataError("node", SHA(7), "value");
            }
            seenDuring.push(source.pinned.get(SHA(7)));
            return 1;
        });
        expect(result).toBe(1);
        expect(seenDuring).toEqual([1]);
        expect(source.pinned.get(SHA(7))).toBe(0);
    });

    test("offline it gives up at once with 'needs vau.place' and fetches nothing", async () => {
        const source = recordingSource({ online: false });
        const { attempts, procedure } = failingThen([SHA(1)]);
        const error = await withMissingDataRestarts(source, procedure).catch((e) => e);
        expect(isNeedsVauPlaceError(error)).toBe(true);
        expect(error.message).toMatch(/needs vau\.place/);
        expect(error.status).toBe(503);
        expect(attempts.count).toBe(1);
        expect(source.fetched).toEqual([]);
    });

    test("a fetch that fails for want of a connection is 'needs vau.place'", async () => {
        const source = recordingSource({ fail: new GrantUnknownOutcomeError("get", "k", "network down") });
        const { procedure } = failingThen([SHA(1)]);
        const error = await withMissingDataRestarts(source, procedure).catch((e) => e);
        expect(isNeedsVauPlaceError(error)).toBe(true);
        expect(source.pinned.get(SHA(1))).toBe(0);
    });

    test("any other failed fetch passes through as it is", async () => {
        const failure = new Error("the cache item is lost");
        const source = recordingSource({ fail: failure });
        const { procedure } = failingThen([SHA(1)]);
        await expect(withMissingDataRestarts(source, procedure)).rejects.toBe(failure);
    });

    test("it stops when a restart meets an item it already fetched", async () => {
        const source = recordingSource();
        const { attempts, procedure } = failingThen([SHA(1), SHA(2), SHA(1)]);
        const error = await withMissingDataRestarts(source, procedure).catch((e) => e);
        expect(isMissingDataRestartsError(error)).toBe(true);
        expect(error.restarts).toBe(2);
        expect(attempts.count).toBe(3);
        expect(source.fetched).toEqual([SHA(1), SHA(2)]);
    });

    test("a guard caps the restarts", async () => {
        const source = recordingSource();
        const shas = Array.from({ length: MISSING_DATA_RESTART_CAP + 5 }, (_, i) => SHA(i + 1));
        const { attempts, procedure } = failingThen(shas);
        const error = await withMissingDataRestarts(source, procedure).catch((e) => e);
        expect(isMissingDataRestartsError(error)).toBe(true);
        expect(attempts.count).toBe(MISSING_DATA_RESTART_CAP + 1);
    });

    test("a dropped Journal row and any other error pass through without a fetch", async () => {
        const source = recordingSource();
        const journal = makeMissingDataError("journal dropped|a|1|9", SHA(9), "journal");
        await expect(withMissingDataRestarts(source, async () => { throw journal; })).rejects.toBe(journal);
        const other = new Error("boom");
        await expect(withMissingDataRestarts(source, async () => { throw other; })).rejects.toBe(other);
        expect(source.fetched).toEqual([]);
    });

    test("what the prefetch names is fetched before the first attempt, and only online", async () => {
        const source = recordingSource();
        const order = [];
        const prefetch = async () => [makeMissingDataError("a", SHA(1), "value"), makeMissingDataError("b", SHA(1), "value")];
        const original = source.fetchValue;
        source.fetchValue = async (sha) => { order.push("fetch " + sha.slice(-1)); await original(sha); };
        await withMissingDataRestarts(source, async () => { order.push("attempt"); }, prefetch);
        expect(order).toEqual(["fetch 1", "attempt"]);

        const offline = recordingSource({ online: false });
        let asked = false;
        await withMissingDataRestarts(offline, async () => "ok", async () => { asked = true; return []; });
        expect(asked).toBe(false);
    });
});
