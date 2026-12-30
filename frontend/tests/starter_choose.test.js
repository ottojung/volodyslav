/**
 * The starter's choices (`src/starter/choose.js`): which build to try, and what each
 * answer leads to, for every way a start can go.
 */

import { RETRY_MILLIS, afterOutcome, beforeAttempt, emptyRegistry, firstAttempt, isOlder, mayBeNext, newestFirst, shouldTryNext, waitingUpdate } from "../src/starter/choose.js";

const NOW = 1_000_000_000;

/** @param {Partial<import('../src/starter/choose.js').Registry>} fields */
function registry(fields) {
    return { ...emptyRegistry(), ...fields };
}

/** @param {string} reason @param {Partial<import('../src/starter/choose.js').Failure>} [fields] */
function failureOf(reason, fields = {}) {
    return { version: "b", reason, detail: "", atMillis: NOW - 1, ...fields };
}

/**
 * Run one start: every attempt, with the outcome `answer` gives for it, until a step
 * that is not another try; `complete` are the builds whose files are whole here.
 * @param {import('../src/starter/choose.js').Registry} start
 * @param {(attempt: import('../src/starter/choose.js').Attempt) => import('../src/starter/choose.js').Outcome} answer
 * @param {Array<string>} [complete]
 */
function runStart(start, answer, complete = []) {
    let current = start;
    let attempt = firstAttempt(current, NOW);
    const attempts = [];
    /** @type {string | undefined} */
    let missing = undefined;
    for (;;) {
        if (attempt === undefined) return { registry: current, attempts, step: { kind: "fetch-newest" } };
        attempts.push(attempt);
        current = beforeAttempt(current, attempt, NOW);
        const { registry: after, step } = afterOutcome(current, attempts, answer(attempt), NOW, complete);
        current = after;
        if (step.kind !== "try") return { registry: current, attempts, step, missing };
        if (step.missing !== undefined) missing = step.missing;
        attempt = step.attempt;
    }
}

/**
 * Engines over data stored at `stored`: each opens its own version, migrates from a
 * listed one when `migrates`, and stays otherwise.
 * @param {{ stored: string | undefined }} data
 * @param {{ migrates?: boolean, failWith?: string, crash?: 'before' | 'after', missing?: Array<string> }} [how]
 */
function engines(data, how = {}) {
    return (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => {
        if (how.missing?.includes(attempt.version)) return { kind: "missing", detail: "gone" };
        if (data.stored === undefined || data.stored === attempt.version) return { kind: "open" };
        if (!attempt.migrateFrom.includes(data.stored)) return { kind: "stayed", storedVersion: data.stored, reason: "other-version", detail: "" };
        if (how.crash === "after") { data.stored = attempt.version; return { kind: "crashed", detail: "killed" }; }
        if (how.crash === "before") return { kind: "crashed", detail: "killed" };
        if (how.failWith !== undefined) return { kind: "stayed", storedVersion: data.stored, reason: how.failWith, detail: "no" };
        if (how.migrates === true) { data.stored = attempt.version; return { kind: "open" }; }
        return { kind: "stayed", storedVersion: data.stored, reason: "error", detail: "no" };
    };
}

describe("which build a start tries first", () => {
    test("nothing known: the newest is fetched", () => {
        expect(firstAttempt(emptyRegistry(), NOW)).toBeUndefined();
    });
    test("the live build, when no update waits", () => {
        expect(firstAttempt(registry({ live: "a" }), NOW)).toEqual({ version: "a", migrateFrom: [], candidate: false });
        expect(firstAttempt(registry({ live: "a", next: "a" }), NOW)).toEqual({ version: "a", migrateFrom: [], candidate: false });
    });
    test("a waiting update, asked to migrate from the live build", () => {
        expect(firstAttempt(registry({ live: "a", next: "b" }), NOW)).toEqual({ version: "b", migrateFrom: ["a"], candidate: true });
    });
    test("after a failure for want of vau.place, at every start", () => {
        const failure = failureOf("needs-vau-place");
        expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW)).toBe(true);
    });
    test("after another failure, once a day, or when the button was pressed", () => {
        for (const reason of ["error", "incompatible", "skipped", "interrupted"]) {
            const failure = failureOf(reason);
            expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW)).toBe(false);
            expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW - 1 + RETRY_MILLIS)).toBe(true);
            expect(shouldTryNext(registry({ live: "a", next: "b", failure, retry: true }), NOW)).toBe(true);
        }
    });
    test("a failure of an older download does not hold back a newer one", () => {
        const failure = failureOf("error");
        expect(shouldTryNext(registry({ live: "a", next: "c", failure }), NOW)).toBe(true);
    });
    test("a try the tab ended counts as interrupted from its start, and waits a day", () => {
        const current = beforeAttempt(registry({ live: "a", next: "b" }), { version: "b", migrateFrom: ["a"], candidate: true }, NOW);
        expect(current.failure).toEqual({ version: "b", reason: "interrupted", detail: expect.any(String), atMillis: NOW });
        expect(shouldTryNext(current, NOW + 1)).toBe(false);
        expect(shouldTryNext(current, NOW + RETRY_MILLIS)).toBe(true);
        expect(shouldTryNext({ ...current, retry: true }, NOW + 1)).toBe(true);
    });
});

describe("the order of releases", () => {
    test("is the commit count of git describe versions of one tag", () => {
        expect(isOlder("v0.1.0-7660-g6fd92509", "v0.1.0-7669-gaaaaaaaa")).toBe(true);
        expect(isOlder("v0.1.0-7669-gaaaaaaaa", "v0.1.0-7660-g6fd92509")).toBe(false);
        expect(isOlder("v0.1.0-7669-g6fd92509-u1A", "v0.1.0-7669-g6fd92509-u1B")).toBe(false);
        expect(isOlder("v0.1.0-7669-g6fd92509-u1B", "v0.1.0-7669-g6fd92509-u1A")).toBe(false);
        expect(isOlder("v0.2.0", "v0.2.0-1-gaaaaaaa")).toBe(true);
    });
    test("of two tags that are numbers, is the order of their numbers", () => {
        expect(isOlder("v0.1.0-9009-g6fd92509", "v0.2.0-2-gbbbbbbbb")).toBe(true);
        expect(isOlder("v0.2.0-2-gbbbbbbbb", "v0.1.0-9009-g6fd92509")).toBe(false);
        expect(isOlder("v0.9.0-5-gaaaaaaa", "v0.10.0-1-gaaaaaaa")).toBe(true);
        expect(isOlder("v0.1.0-9009-g6fd92509", "v0.2.0")).toBe(true);
    });
    test("does not order names it cannot read as releases, nor tags that are not numbers", () => {
        expect(isOlder("a", "b")).toBe(false);
        expect(isOlder("b", "a")).toBe(false);
        expect(isOlder("v0.1.0-3-gaaaaaaa", "milestone-1-gaaaaaaa")).toBe(false);
        expect(isOlder("milestone-1-gaaaaaaa", "v0.1.0-3-gaaaaaaa")).toBe(false);
        expect(isOlder("v1.0-3-gaaaaaaa", "v1.0.0-1-gaaaaaaa")).toBe(false);
        expect(isOlder("v1.0.0-1-gaaaaaaa", "v1.0-3-gaaaaaaa")).toBe(false);
    });
    test("lists builds newest first, those it cannot order last, in one order whatever order they come in", () => {
        const newestToOldest = ["v0.10.0-1-gaaaaaaa", "v0.2.0-2-gbbbbbbb", "v0.2.0", "v0.1.0-9009-gccccccc-u10B", "v0.1.0-9009-gccccccc-u10A", "v0.1.0-12-gaaaaaaa", "zeta-4-gaaaaaaa", "zeta", "b", "a"];
        const shuffled = [5, 9, 0, 7, 2, 4, 8, 1, 6, 3].map((index) => newestToOldest[index] ?? "");
        expect([...shuffled].sort(newestFirst)).toEqual(newestToOldest);
        expect([...shuffled].reverse().sort(newestFirst)).toEqual(newestToOldest);
        for (const [index, version] of newestToOldest.entries()) {
            for (const older of newestToOldest.slice(index + 1)) expect(isOlder(version, older)).toBe(false);
        }
    });
    test("no version that was live here, and none older than live, is taken as the update", () => {
        const current = registry({ live: "v0.1.0-20-gbbbbbbbb", wasLive: ["v0.1.0-30-gcccccccc", "v0.1.0-20-gbbbbbbbb"] });
        expect(mayBeNext(current, "v0.1.0-30-gcccccccc")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-10-gaaaaaaaa")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-20-gbbbbbbbb")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-40-gdddddddd")).toBe(true);
        const back = { ...current, next: "v0.1.0-10-gaaaaaaaa" };
        expect(shouldTryNext(back, NOW)).toBe(false);
        expect(waitingUpdate(back)).toBeUndefined();
        expect(firstAttempt(back, NOW)).toEqual({ version: "v0.1.0-20-gbbbbbbbb", migrateFrom: [], candidate: false });
    });
});

describe("a start", () => {
    test("with the update going through: it becomes live, and nothing waits", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b", retry: true }), engines(data, { migrates: true }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual(["b"]);
        expect(run.registry).toEqual(registry({ live: "b", wasLive: ["b"] }));
        expect(waitingUpdate(run.registry)).toBeUndefined();
    });

    test("offline: the update stays, the live build opens, and the update waits with its reason", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b" }), engines(data, { failWith: "needs-vau-place" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts).toEqual([{ version: "b", migrateFrom: ["a"], candidate: true }, { version: "a", migrateFrom: [], candidate: false }]);
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "needs-vau-place" } });
        expect(waitingUpdate(run.registry)).toMatchObject({ version: "b", failure: { reason: "needs-vau-place" } });
        // The next start tries again.
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(true);
    });

    test("after another failure the update waits a day", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b" }), engines(data, { failWith: "incompatible" }));
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "incompatible" } });
        expect(firstAttempt(run.registry, NOW + 1)).toEqual({ version: "a", migrateFrom: [], candidate: false });
    });

    test("a crash before the switch: the old build opens", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b" }), engines(data, { crash: "before" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual(["b", "a"]);
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "error" } });
    });

    test("a crash after the switch: the old build stays away and the new one opens", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b" }), engines(data, { crash: "after" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([["b", ["a"]], ["a", []], ["b", []]]);
        expect(run.registry).toEqual(registry({ live: "b", wasLive: ["b"] }));
    });

    test("the data's own build failing after the switch: its version is live, so the next update migrates from it", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b", wasLive: ["a"] }), (attempt) => {
            if (attempt.version === "b" && attempt.migrateFrom.includes("a")) { data.stored = "b"; return { kind: "crashed", detail: "killed" }; }
            if (attempt.version === "b") return { kind: "crashed", detail: "b fails on its data" };
            return engines(data)(attempt);
        });
        expect(run.step).toEqual({ kind: "fail", detail: "b fails on its data" });
        expect(run.registry).toMatchObject({ live: "b", wasLive: ["a", "b"] });
        // A fixed release c, once downloaded, migrates from b.
        expect(firstAttempt({ ...run.registry, next: "c" }, NOW)).toEqual({ version: "c", migrateFrom: ["b"], candidate: true });
    });

    test("a tab closed during the update: the next start knows it as a failure, and still opens the data's build", () => {
        const during = beforeAttempt(registry({ live: "a", next: "b" }), { version: "b", migrateFrom: ["a"], candidate: true }, NOW);
        expect(during.failure).toMatchObject({ version: "b", reason: "interrupted" });
        for (const stored of ["a", "b"]) {
            const run = runStart(during, engines({ stored }));
            expect({ step: run.step, live: run.registry.live }).toEqual({ step: { kind: "mount" }, live: stored });
        }
    });

    test("a skip: the update waits a day, says it was skipped, and the build of the data's version opens", () => {
        const skipped = (/** @type {string} */ stored) => runStart(registry({ live: "a", next: "b" }), (attempt) => (attempt.candidate ? { kind: "skipped" } : engines({ stored })(attempt)));
        const before = skipped("a");
        expect({ step: before.step, live: before.registry.live }).toEqual({ step: { kind: "mount" }, live: "a" });
        expect(waitingUpdate(before.registry)).toEqual({ version: "b", failure: { version: "b", reason: "skipped", detail: "", atMillis: NOW } });
        const after = skipped("b");
        expect({ step: after.step, live: after.registry.live }).toEqual({ step: { kind: "mount" }, live: "b" });
    });

    test("an update whose files are here but whose entry does not load is a failure of it, and waits a day", () => {
        const run = runStart(registry({ live: "a", next: "b" }), (attempt) => (attempt.candidate ? { kind: "crashed", detail: "did not load" } : { kind: "open" }));
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "error", detail: "did not load" } });
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(false);
    });

    test("an update that could not run for a full storage is a failure of that reason, and waits a day", () => {
        const run = runStart(registry({ live: "a", next: "b" }), (attempt) => (attempt.candidate ? { kind: "crashed", detail: "This browser's storage is full.", storageFull: true } : { kind: "open" }));
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "storage-full" } });
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(false);
    });

    test("a download whose files are gone is forgotten, and the live build opens", () => {
        const run = runStart(registry({ live: "a", next: "b" }), engines({ stored: "a" }, { missing: ["b"] }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toEqual(registry({ live: "a", wasLive: ["a"] }));
    });

    test("the files of the data's version are gone: it says so and opens nothing", () => {
        const run = runStart(registry({ live: "a" }), engines({ stored: "a" }, { missing: ["a"] }));
        expect(run.step).toEqual({ kind: "missing", version: "a" });
    });

    test("data at a version no slot names: its build is opened", () => {
        const run = runStart(registry({ live: "a", next: "b" }), engines({ stored: "c" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual(["b", "c"]);
        expect(run.registry).toMatchObject({ live: "c", next: "b", failure: undefined });
    });

    test("a build that stays away from its own version ends the start", () => {
        const stubborn = () => ({ kind: "stayed", storedVersion: "a", reason: "error", detail: "no" });
        const run = runStart(registry({ live: "a" }), stubborn);
        expect(run.step.kind).toBe("fail");
        expect(run.attempts).toHaveLength(1);
    });
});

describe("a start whose guess fails", () => {
    /** A broken former update `c` crashes; the others answer as engines over data at `a`. */
    const brokenC = (/** @type {{ stored: string }} */ data) => (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.version === "c" ? { kind: "crashed", detail: "The engine stopped." } : engines(data)(attempt));

    test("a registry made again names a broken build: the other complete builds are tried, and the data's own opens", () => {
        const run = runStart(registry({ live: "c" }), brokenC({ stored: "a" }), ["c", "b", "a"]);
        expect(run.step).toEqual({ kind: "mount" });
        // `b` stays away from the data at `a`, so it is tried as the update from `a`,
        // which fails here; the data's own build then opens.
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([["c", []], ["b", []], ["b", ["a"]], ["a", []]]);
        expect(run.registry).toMatchObject({ live: "a", next: "b", failure: { version: "b", reason: "error" } });
    });

    test("the data's own build is the newest complete one but the registry is gone: it opens first", () => {
        const run = runStart(registry({ live: "a" }), engines({ stored: "a" }), ["a", "c"]);
        expect(run.attempts.map((a) => a.version)).toEqual(["a"]);
        expect(run.step).toEqual({ kind: "mount" });
    });

    test("every complete build tried and none opens: the start says so, trying none twice", () => {
        const crashing = () => ({ kind: "crashed", detail: "The engine stopped." });
        const run = runStart(registry({ live: "c" }), crashing, ["c", "b", "a"]);
        expect(run.step.kind).toBe("fail");
        expect(run.attempts.map((a) => a.version)).toEqual(["c", "b", "a"]);
    });

    test("an update that fails, then a live build that crashes: the other complete builds are tried too", () => {
        const answer = (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.candidate ? { kind: "stayed", storedVersion: "a", reason: "error", detail: "no" } : attempt.version === "a" ? { kind: "crashed", detail: "The engine stopped." } : engines({ stored: "a" })(attempt));
        const run = runStart(registry({ live: "a", next: "b" }), answer, ["b", "a", "z"]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([["b", true], ["a", false], ["b", false], ["z", false]]);
        expect(run.step.kind).toBe("fail");
    });

    test("the data's build is missing and another complete build is not the data's: it still says the files are missing", () => {
        const run = runStart(registry({ live: "a" }), engines({ stored: "a" }, { missing: ["a"] }), ["b"]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([["a", false], ["b", false], ["b", true]]);
        expect(run.step.kind).toBe("fail");
        expect(run.missing).toBe("a");
    });

    test("the data's build is missing and another complete build migrates from it: that update opens", () => {
        const run = runStart(registry({ live: "a" }), engines({ stored: "a" }, { missing: ["a"], migrates: true }), ["b"]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([["a", []], ["b", []], ["b", ["a"]]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toMatchObject({ live: "b", next: undefined, wasLive: ["a", "b"] });
    });
});

describe("a start whose registry did not last", () => {
    test("the newest build, made live again, stays away from older data: it is tried as the update at once", () => {
        const data = { stored: "b" };
        const run = runStart(registry({ live: "d" }), engines(data, { migrates: true }), ["d"]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom, a.candidate])).toEqual([["d", [], false], ["d", ["b"], true]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(data.stored).toBe("d");
        expect(run.registry).toMatchObject({ live: "d", next: undefined, failure: undefined, wasLive: ["b", "d"] });
    });

    test("an update tried at once that fails: the data's build opens, and the update waits a day", () => {
        const run = runStart(registry({ live: "d" }), engines({ stored: "b" }, { failWith: "incompatible" }), ["d"]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([["d", false], ["d", true], ["b", false]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toMatchObject({ live: "b", next: "d", failure: { version: "d", reason: "incompatible" } });
        expect(firstAttempt(run.registry, NOW + 1)).toEqual({ version: "b", migrateFrom: [], candidate: false });
    });

    test("not when the registry names another update, nor for a version that was live here", () => {
        const waiting = registry({ live: "c", next: "e", failure: failureOf("error", { version: "e" }) });
        expect(runStart(waiting, engines({ stored: "b" })).attempts.map((a) => a.version)).toEqual(["c", "b"]);
        const former = registry({ live: "c", wasLive: ["c"] });
        expect(runStart(former, engines({ stored: "b" })).attempts.map((a) => a.version)).toEqual(["c", "b"]);
        const older = registry({ live: "v0.1.0-10-gaaaaaaaa" });
        const run = runStart(older, engines({ stored: "v0.1.0-20-gbbbbbbbb" }));
        expect(run.attempts.map((a) => a.candidate)).toEqual([false, false]);
    });

    test("not after a recent failure of that update, unless it is for want of vau.place", () => {
        const failed = registry({ live: "d", failure: failureOf("error", { version: "d" }) });
        expect(runStart(failed, engines({ stored: "b" })).attempts.map((a) => a.candidate)).toEqual([false, false]);
        const offline = registry({ live: "d", failure: failureOf("needs-vau-place", { version: "d" }) });
        expect(runStart(offline, engines({ stored: "b" }, { migrates: true })).attempts.map((a) => a.candidate)).toEqual([false, true]);
    });
});
