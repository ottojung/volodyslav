/**
 * The starter's choices (`src/starter/choose.js`): which build to try, and what each
 * answer leads to, for every way a start can go.
 */

import { RECHECK_MILLIS, RETRY_MILLIS, afterOutcome, beforeAttempt, emptyRegistry, firstAttempt, isOlder, mayBeNext, newestFirst, recheckDue, refusedRelease, shouldTryNext, waitingUpdate } from "../src/starter/choose.js";

const NOW = 1_000_000_000;

/** Releases of one tag, oldest first, so each one's name proves it newer than the one before (`isOlder`). */
const [Z, A, B, C, D, E] = [0, 1, 2, 3, 4, 5].map((count) => `v0.1.0-${count}-g000000${count}`);

/** @param {Partial<import('../src/starter/choose.js').Registry>} fields */
function registry(fields) {
    return { ...emptyRegistry(), ...fields };
}

/** @param {string} reason @param {Partial<import('../src/starter/choose.js').Failure>} [fields] */
function failureOf(reason, fields = {}) {
    return { version: B, reason, detail: "", atMillis: NOW - 1, ...fields };
}

/**
 * Run one start: every attempt, with the outcome `answer` gives for it, until a step
 * that is not another try; `here` are the builds here, whole ones first; `first` the
 * first attempt, where the starter takes the newest release from vau.place.
 * @param {import('../src/starter/choose.js').Registry} start
 * @param {(attempt: import('../src/starter/choose.js').Attempt) => import('../src/starter/choose.js').Outcome} answer
 * @param {Array<string>} [here]
 * @param {import('../src/starter/choose.js').Attempt} [first]
 */
function runStart(start, answer, here = [], first = undefined) {
    let current = start;
    let attempt = first ?? firstAttempt(current, NOW);
    const attempts = [];
    /** @type {string | undefined} */
    let missing = undefined;
    for (;;) {
        if (attempt === undefined) return { registry: current, attempts, step: { kind: "fetch-newest" } };
        attempts.push(attempt);
        current = beforeAttempt(current, attempt, NOW);
        const { registry: after, step } = afterOutcome(current, attempts, answer(attempt), NOW, here);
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
        expect(firstAttempt(registry({ live: A }), NOW)).toEqual({ version: A, migrateFrom: [], candidate: false });
        expect(firstAttempt(registry({ live: A, next: A }), NOW)).toEqual({ version: A, migrateFrom: [], candidate: false });
    });
    test("a waiting update, asked to migrate from the live build", () => {
        expect(firstAttempt(registry({ live: A, next: B }), NOW)).toEqual({ version: B, migrateFrom: [A], candidate: true });
    });
    test("after a failure for want of vau.place, at every start", () => {
        const failure = failureOf("needs-vau-place");
        expect(shouldTryNext(registry({ live: A, next: B, failure }), NOW)).toBe(true);
    });
    test("after another failure, once a day, or when the button was pressed", () => {
        for (const reason of ["error", "incompatible", "skipped", "interrupted"]) {
            const failure = failureOf(reason);
            expect(shouldTryNext(registry({ live: A, next: B, failure }), NOW)).toBe(false);
            expect(shouldTryNext(registry({ live: A, next: B, failure }), NOW - 1 + RETRY_MILLIS)).toBe(true);
            expect(shouldTryNext(registry({ live: A, next: B, failure, retry: true }), NOW)).toBe(true);
        }
    });
    test("a failure of an older download does not hold back a newer one", () => {
        const failure = failureOf("error");
        expect(shouldTryNext(registry({ live: A, next: C, failure }), NOW)).toBe(true);
    });
    test("a try the tab ended counts as interrupted from its start, and waits a day", () => {
        const current = beforeAttempt(registry({ live: A, next: B }), { version: B, migrateFrom: [A], candidate: true }, NOW);
        expect(current.failure).toEqual({ version: B, reason: "interrupted", detail: expect.any(String), atMillis: NOW });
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
    test("only a version whose name proves it newer than live is taken as the update", () => {
        const current = registry({ live: "v0.1.0-20-gbbbbbbbb" });
        expect(mayBeNext(current, "v0.1.0-10-gaaaaaaaa")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-20-gbbbbbbbb")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-20-gbbbbbbbb-other")).toBe(false);
        expect(mayBeNext(current, "milestone-40-gdddddddd")).toBe(false);
        expect(mayBeNext(current, "v0.1.0-40-gdddddddd")).toBe(true);
        expect(mayBeNext(current, "v0.2.0-1-geeeeeee")).toBe(true);
        expect(mayBeNext(registry({ live: "v0.2.0-1-geeeeeee" }), "v0.1.0-40-gdddddddd")).toBe(false);
        expect(mayBeNext(emptyRegistry(), "v0.1.0-10-gaaaaaaaa")).toBe(true);
        const back = { ...current, next: "v0.1.0-10-gaaaaaaaa" };
        expect(shouldTryNext(back, NOW)).toBe(false);
        expect(waitingUpdate(back)).toBeUndefined();
        expect(firstAttempt(back, NOW)).toEqual({ version: "v0.1.0-20-gbbbbbbbb", migrateFrom: [], candidate: false });
    });
});

describe("a release this browser can't take", () => {
    test("is one whose name is ordered neither before nor after the data's", () => {
        const at = (/** @type {string} */ live) => ({ ...emptyRegistry(), live });
        expect(refusedRelease(at("v0.3.1-rc2"), "v0.3.1")).toBe("v0.3.1");
        expect(refusedRelease(at("journal-production-ready-210-gaaaaaaa"), "v0.4.0-10-gbbbbbbb")).toBe("v0.4.0-10-gbbbbbbb");
        expect(refusedRelease(at("v0.3.0-9-gaaaaaaa"), "v0.3.0-9-gaaaaaaa-dirty")).toBe("v0.3.0-9-gaaaaaaa-dirty");
    });
    test("is not one that is newer, the data's own, one that goes back, or any with nothing live", () => {
        const at = (/** @type {string} */ live) => ({ ...emptyRegistry(), live });
        expect(refusedRelease(at("v0.3.0-9-gaaaaaaa"), "v0.3.0-10-gbbbbbbb")).toBeUndefined();
        expect(refusedRelease(at("v0.3.0-9-gaaaaaaa"), "v0.3.0-9-gaaaaaaa")).toBeUndefined();
        expect(refusedRelease(at("v0.3.0-9-gaaaaaaa"), "v0.1.9-500-gbbbbbbb")).toBeUndefined();
        expect(refusedRelease(emptyRegistry(), "v0.3.1-rc2")).toBeUndefined();
    });
});

describe("a start", () => {
    test("with the update going through: it becomes live, and nothing waits", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B, retry: true }), engines(data, { migrates: true }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual([B]);
        expect(run.registry).toEqual(registry({ live: B }));
        expect(waitingUpdate(run.registry)).toBeUndefined();
    });

    test("offline: the update stays, the live build opens, and the update waits with its reason", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), engines(data, { failWith: "needs-vau-place" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts).toEqual([{ version: B, migrateFrom: [A], candidate: true }, { version: A, migrateFrom: [], candidate: false }]);
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "needs-vau-place" } });
        expect(waitingUpdate(run.registry)).toMatchObject({ version: B, failure: { reason: "needs-vau-place" } });
        // The next start tries again.
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(true);
    });

    test("after another failure the update waits a day", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), engines(data, { failWith: "incompatible" }));
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "incompatible" } });
        expect(firstAttempt(run.registry, NOW + 1)).toEqual({ version: A, migrateFrom: [], candidate: false });
    });

    test("a crash before the switch: the old build opens", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), engines(data, { crash: "before" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual([B, A]);
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "error" } });
    });

    test("a crash after the switch: the old build stays away and the new one opens", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), engines(data, { crash: "after" }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[B, [A]], [A, []], [B, []]]);
        expect(run.registry).toEqual(registry({ live: B }));
    });

    test("an update whose start fails after its switch: its version is live, and the page says so, trying no other build", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), (attempt) => {
            if (attempt.version === B && attempt.migrateFrom.includes(A)) { data.stored = B; return { kind: "failed", detail: "the graph did not load" }; }
            return engines(data)(attempt);
        }, [B, A]);
        expect(run.attempts.map((a) => a.version)).toEqual([B]);
        expect(run.step).toEqual({ kind: "fail", detail: expect.stringContaining("the graph did not load") });
        expect(run.registry).toEqual(registry({ live: B }));
    });

    test("the data's own build whose start fails at its own version: the page says so at every start, trying no other build", () => {
        const failing = () => ({ kind: "failed", detail: "the graph did not load" });
        for (const start of [registry({ live: B }), registry({ live: B, retry: true })]) {
            const run = runStart(start, failing, [B, A]);
            expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[B, []]]);
            expect(run.step).toEqual({ kind: "fail", detail: `Volodyslav ${B}, the version the data is at, stopped as it started (the graph did not load). Nothing saved is lost.` });
            expect(run.registry).toEqual(registry({ live: B }));
        }
    });

    test("the data's own build failing after the switch: its version is live, so the next update migrates from it", () => {
        const data = { stored: A };
        const run = runStart(registry({ live: A, next: B }), (attempt) => {
            if (attempt.version === B && attempt.migrateFrom.includes(A)) { data.stored = B; return { kind: "crashed", detail: "killed" }; }
            if (attempt.version === B) return { kind: "crashed", detail: "b fails on its data" };
            return engines(data)(attempt);
        });
        expect(run.step).toEqual({ kind: "fail", detail: "b fails on its data" });
        expect(run.registry).toMatchObject({ live: B });
        // A fixed release c, once downloaded, migrates from b.
        expect(firstAttempt({ ...run.registry, next: C }, NOW)).toEqual({ version: C, migrateFrom: [B], candidate: true });
    });

    test("a tab closed during the update: the next start knows it as a failure, and still opens the data's build", () => {
        const during = beforeAttempt(registry({ live: A, next: B }), { version: B, migrateFrom: [A], candidate: true }, NOW);
        expect(during.failure).toMatchObject({ version: B, reason: "interrupted" });
        for (const stored of [A, B]) {
            const run = runStart(during, engines({ stored }));
            expect({ step: run.step, live: run.registry.live }).toEqual({ step: { kind: "mount" }, live: stored });
        }
    });

    test("a skip: the update waits a day, says it was skipped, and the build of the data's version opens", () => {
        const skipped = (/** @type {string} */ stored) => runStart(registry({ live: A, next: B }), (attempt) => (attempt.candidate ? { kind: "skipped" } : engines({ stored })(attempt)));
        const before = skipped(A);
        expect({ step: before.step, live: before.registry.live }).toEqual({ step: { kind: "mount" }, live: A });
        expect(waitingUpdate(before.registry)).toEqual({ version: B, failure: { version: B, reason: "skipped", detail: "", atMillis: NOW } });
        const after = skipped(B);
        expect({ step: after.step, live: after.registry.live }).toEqual({ step: { kind: "mount" }, live: B });
    });

    test("an update whose files are here but whose entry does not load is a failure of it, and waits a day", () => {
        const run = runStart(registry({ live: A, next: B }), (attempt) => (attempt.candidate ? { kind: "crashed", detail: "did not load" } : { kind: "open" }));
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "error", detail: "did not load" } });
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(false);
    });

    test("an update that could not run for a full storage is a failure of that reason, and waits a day", () => {
        const run = runStart(registry({ live: A, next: B }), (attempt) => (attempt.candidate ? { kind: "crashed", detail: "This browser's storage is full.", storageFull: true } : { kind: "open" }));
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "storage-full" } });
        expect(firstAttempt(run.registry, NOW + 1)?.candidate).toBe(false);
    });

    test("a download whose files are gone is forgotten, and the live build opens", () => {
        const run = runStart(registry({ live: A, next: B }), engines({ stored: A }, { missing: [B] }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toEqual(registry({ live: A }));
    });

    test("the files of the data's version are gone: it says so and opens nothing", () => {
        const run = runStart(registry({ live: A }), engines({ stored: A }, { missing: [A] }));
        expect(run.step).toEqual({ kind: "missing", version: A });
    });

    test("data at a version no slot names: its build is opened", () => {
        const run = runStart(registry({ live: A, next: B }), engines({ stored: C }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual([B, C]);
        expect(run.registry).toMatchObject({ live: C, next: B, failure: undefined });
    });

    test("a build that stays away from its own version ends the start", () => {
        const stubborn = () => ({ kind: "stayed", storedVersion: A, reason: "error", detail: "no" });
        const run = runStart(registry({ live: A }), stubborn);
        expect(run.step.kind).toBe("fail");
        expect(run.attempts).toHaveLength(1);
    });
});

describe("a restore link's data at another version, with nothing stored yet", () => {
    /**
     * Engines of a browser that joined with a restore link whose data is at `at`: the
     * build of `at` restores it; another stays away and names it, whatever it is asked to
     * migrate from.
     * @param {string} at
     * @param {Array<string>} [missing]
     */
    const linkEngines = (at, missing = []) => (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => {
        if (missing.includes(attempt.version)) return { kind: "missing", detail: "gone" };
        if (attempt.version === at) return { kind: "open" };
        return { kind: "stayed", storedVersion: at, reason: "other-version", detail: "", fromLink: true };
    };

    test("is restored by the build of its version, and nothing is live before that", () => {
        const run = runStart(registry({ live: D }), linkEngines(B), [D]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[D, []], [B, []]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toEqual(registry({ live: B }));
    });

    test("whose version's build can't be had, older, newer or of no known order: refused in plain words, nothing migrated or written", () => {
        for (const at of [B, E, "milestone-3-g0000003", "v0.1.0-4-g0000004-dirty"]) {
            const start = registry({ live: D });
            const run = runStart(start, linkEngines(at, [at]), [D, C]);
            expect(run.attempts.map((a) => a.version)).toEqual([D, at]);
            expect(run.step).toEqual({ kind: "missing", version: at, link: true });
            expect(run.registry).toEqual(start);
        }
    });
});

describe("a start whose guess fails", () => {
    /** A broken former update `c` crashes; the others answer as engines over data at `a`. */
    const brokenC = (/** @type {{ stored: string }} */ data) => (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.version === C ? { kind: "crashed", detail: "The engine stopped." } : engines(data)(attempt));

    test("a registry made again names a broken build: the other complete builds are tried, and the data's own opens", () => {
        const run = runStart(registry({ live: C }), brokenC({ stored: A }), [C, B, A]);
        expect(run.step).toEqual({ kind: "mount" });
        // `b` stays away from the data at `a`, so it is tried as the update from `a`,
        // which fails here; the data's own build then opens.
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[C, []], [B, []], [B, [A]], [A, []]]);
        expect(run.registry).toMatchObject({ live: A, next: B, failure: { version: B, reason: "error" } });
    });

    test("the data's own build is the newest complete one but the registry is gone: it opens first", () => {
        const run = runStart(registry({ live: A }), engines({ stored: A }), [A, C]);
        expect(run.attempts.map((a) => a.version)).toEqual([A]);
        expect(run.step).toEqual({ kind: "mount" });
    });

    test("every complete build tried and none opens: the start says so, trying none twice", () => {
        const crashing = () => ({ kind: "crashed", detail: "The engine stopped." });
        const run = runStart(registry({ live: C }), crashing, [C, B, A]);
        expect(run.step.kind).toBe("fail");
        expect(run.attempts.map((a) => a.version)).toEqual([C, B, A]);
    });

    test("an update that fails, then a live build that crashes: the other complete builds are tried too", () => {
        const answer = (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.candidate ? { kind: "stayed", storedVersion: A, reason: "error", detail: "no" } : attempt.version === A ? { kind: "crashed", detail: "The engine stopped." } : engines({ stored: A })(attempt));
        const run = runStart(registry({ live: A, next: B }), answer, [B, A, Z]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([[B, true], [A, false], [B, false], [Z, false]]);
        expect(run.step.kind).toBe("fail");
    });

    test("the data's build is missing and another complete build is not the data's: it still says the files are missing", () => {
        const run = runStart(registry({ live: A }), engines({ stored: A }, { missing: [A] }), [B]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([[A, false], [B, false], [B, true]]);
        expect(run.step.kind).toBe("fail");
        expect(run.missing).toBe(A);
    });

    test("the data's build is missing and another complete build migrates from it: that update opens", () => {
        const run = runStart(registry({ live: A }), engines({ stored: A }, { missing: [A], migrates: true }), [B]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[A, []], [B, []], [B, [A]]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toMatchObject({ live: B, next: undefined });
    });
});

describe("a start with nothing here whole", () => {
    const crashesAt = (/** @type {string} */ broken, /** @type {{ stored: string }} */ data) => (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.version === broken ? { kind: "crashed", detail: "The engine stopped." } : engines(data)(attempt));
    const newest = (/** @type {string} */ version) => ({ version, migrateFrom: [], candidate: false });

    test("a newest release that crashes: each build a cache here still names is tried, and the data's own opens", () => {
        const run = runStart(emptyRegistry(), crashesAt(E, { stored: C }), [E, C], newest(E));
        expect(run.attempts.map((a) => [a.version, a.migrateFrom])).toEqual([[E, []], [C, []]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toMatchObject({ live: C });
    });

    test("a newest release that crashes, a named build older than the data: it answers the data's version, whose build opens", () => {
        const run = runStart(emptyRegistry(), crashesAt(E, { stored: C }), [E, B], newest(E));
        expect(run.attempts.map((a) => [a.version, a.migrateFrom, a.candidate])).toEqual([[E, [], false], [B, [], false], [C, [], false]]);
        expect(run.step).toEqual({ kind: "mount" });
    });

    test("a guess whose files are gone is not said to be the data's missing build", () => {
        const run = runStart(registry({ live: A }), crashesAt(A, { stored: C }), [A, B], undefined);
        const missingB = (/** @type {import('../src/starter/choose.js').Attempt} */ attempt) => (attempt.version === B ? { kind: "missing", detail: "gone" } : crashesAt(A, { stored: C })(attempt));
        const gone = runStart(registry({ live: A }), missingB, [A, B]);
        expect(gone.step.kind).toBe("fail");
        expect(gone.missing).toBeUndefined();
        expect(run.attempts.map((a) => a.version)).toEqual([A, B, C]);
    });
});

describe("a guess at live, made again with the registry lost", () => {
    const [D9009, W2] = ["v0.1.0-9009-g27d1978e-u10D", "v0.2.0-2-g27d1978e-u10W"];

    test("older than the data by a tag of lower numbers: never its update, and the data's own build opens", () => {
        const data = { stored: W2 };
        const run = runStart(registry({ live: D9009 }), engines(data, { migrates: true }), [D9009, W2]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom, a.candidate])).toEqual([[D9009, [], false], [W2, [], false]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(data.stored).toBe(W2);
        expect(run.registry).toMatchObject({ live: W2, next: undefined });
    });

    test("older than the data by its commit count of the same tag: never its update", () => {
        const data = { stored: "v0.1.0-9-gbbbbbbb" };
        const run = runStart(registry({ live: "v0.1.0-5-gaaaaaaa" }), engines(data, { migrates: true }));
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([["v0.1.0-5-gaaaaaaa", false], ["v0.1.0-9-gbbbbbbb", false]]);
        expect(data.stored).toBe("v0.1.0-9-gbbbbbbb");
    });

    test("of no known order against the data: never its update", () => {
        for (const [guess, stored] of [["milestone-3-gaaaaaaa", "v0.1.0-9-gbbbbbbb"], ["v0.1.0-9-gbbbbbbb-u1B", "v0.1.0-9-gbbbbbbb-u1A"], [B, "a"]]) {
            const data = { stored };
            const run = runStart(registry({ live: guess }), engines(data, { migrates: true }));
            expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([[guess, false], [stored, false]]);
            expect(data.stored).toBe(stored);
        }
    });

    test("newer than the data by a tag of higher numbers: tried as its update at once", () => {
        const data = { stored: D9009 };
        const run = runStart(registry({ live: W2 }), engines(data, { migrates: true }), [W2, D9009]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom, a.candidate])).toEqual([[W2, [], false], [W2, [D9009], true]]);
        expect(data.stored).toBe(W2);
    });

    test("an update the registry names is tried only when it is newer than live", () => {
        expect(firstAttempt(registry({ live: W2, next: D9009 }), NOW)).toEqual({ version: W2, migrateFrom: [], candidate: false });
        expect(firstAttempt(registry({ live: D9009, next: W2 }), NOW)).toEqual({ version: W2, migrateFrom: [D9009], candidate: true });
    });
});

describe("a start whose registry did not last", () => {
    test("the newest build, made live again, stays away from older data: it is tried as the update at once", () => {
        const data = { stored: B };
        const run = runStart(registry({ live: D }), engines(data, { migrates: true }), [D]);
        expect(run.attempts.map((a) => [a.version, a.migrateFrom, a.candidate])).toEqual([[D, [], false], [D, [B], true]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(data.stored).toBe(D);
        expect(run.registry).toMatchObject({ live: D, next: undefined, failure: undefined });
    });

    test("an update tried at once that fails: the data's build opens, and the update waits a day", () => {
        const run = runStart(registry({ live: D }), engines({ stored: B }, { failWith: "incompatible" }), [D]);
        expect(run.attempts.map((a) => [a.version, a.candidate])).toEqual([[D, false], [D, true], [B, false]]);
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toMatchObject({ live: B, next: D, failure: { version: D, reason: "incompatible" } });
        expect(firstAttempt(run.registry, NOW + 1)).toEqual({ version: B, migrateFrom: [], candidate: false });
    });

    test("not when the registry names another update, nor for a build older than the data", () => {
        const waiting = registry({ live: C, next: E, failure: failureOf("error", { version: E }) });
        expect(runStart(waiting, engines({ stored: B })).attempts.map((a) => a.version)).toEqual([C, B]);
        const older = registry({ live: "v0.1.0-10-gaaaaaaaa" });
        const run = runStart(older, engines({ stored: "v0.1.0-20-gbbbbbbbb" }));
        expect(run.attempts.map((a) => a.candidate)).toEqual([false, false]);
    });

    test("not after a recent failure of that update, unless it is for want of vau.place", () => {
        const failed = registry({ live: D, failure: failureOf("error", { version: D }) });
        expect(runStart(failed, engines({ stored: B })).attempts.map((a) => a.candidate)).toEqual([false, false]);
        const offline = registry({ live: D, failure: failureOf("needs-vau-place", { version: D }) });
        expect(runStart(offline, engines({ stored: B }, { migrates: true })).attempts.map((a) => a.candidate)).toEqual([false, true]);
    });
});

describe("the check of the live build's files", () => {
    test("is due with none made, after one of another build, and a day after the last; never with nothing live", () => {
        expect(recheckDue(registry({ live: A }), NOW)).toBe(true);
        expect(recheckDue(registry({ live: B, checked: { version: A, atMillis: NOW } }), NOW)).toBe(true);
        expect(recheckDue(registry({ live: A, checked: { version: A, atMillis: NOW - 1000 } }), NOW)).toBe(false);
        expect(recheckDue(registry({ live: A, checked: { version: A, atMillis: NOW - RECHECK_MILLIS } }), NOW)).toBe(true);
        expect(recheckDue(registry({}), NOW)).toBe(false);
    });
});
