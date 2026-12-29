/**
 * The starter's choices (`src/starter/choose.js`): which build to try, and what each
 * answer leads to, for every way a start can go.
 */

import { RETRY_MILLIS, afterOutcome, beforeAttempt, emptyRegistry, firstAttempt, shouldTryNext, waitingUpdate } from "../src/starter/choose.js";

const NOW = 1_000_000_000;

/** @param {Partial<import('../src/starter/choose.js').Registry>} fields */
function registry(fields) {
    return { ...emptyRegistry(), ...fields };
}

/**
 * Run one start: every attempt, with the outcome `answer` gives for it, until a step
 * that is not another try.
 * @param {import('../src/starter/choose.js').Registry} start
 * @param {(attempt: import('../src/starter/choose.js').Attempt) => import('../src/starter/choose.js').Outcome} answer
 */
function runStart(start, answer) {
    let current = start;
    let attempt = firstAttempt(current, NOW);
    const attempts = [];
    for (;;) {
        if (attempt === undefined) return { registry: current, attempts, step: { kind: "fetch-newest" } };
        attempts.push(attempt);
        current = beforeAttempt(current, attempt, NOW);
        const { registry: after, step } = afterOutcome(current, attempts, answer(attempt), NOW);
        current = after;
        if (step.kind !== "try") return { registry: current, attempts, step };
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
        const failure = { version: "b", reason: "needs-vau-place", detail: "", atMillis: NOW - 1 };
        expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW)).toBe(true);
    });
    test("after another failure, once a day, or when the button was pressed", () => {
        for (const reason of ["error", "incompatible"]) {
            const failure = { version: "b", reason, detail: "", atMillis: NOW - 1 };
            expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW)).toBe(false);
            expect(shouldTryNext(registry({ live: "a", next: "b", failure }), NOW - 1 + RETRY_MILLIS)).toBe(true);
            expect(shouldTryNext(registry({ live: "a", next: "b", failure, retry: true }), NOW)).toBe(true);
        }
    });
    test("a failure of an older download does not hold back a newer one", () => {
        const failure = { version: "b", reason: "error", detail: "", atMillis: NOW - 1 };
        expect(shouldTryNext(registry({ live: "a", next: "c", failure }), NOW)).toBe(true);
    });
});

describe("a start", () => {
    test("with the update going through: it becomes live, and nothing waits", () => {
        const data = { stored: "a" };
        const run = runStart(registry({ live: "a", next: "b", retry: true }), engines(data, { migrates: true }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.attempts.map((a) => a.version)).toEqual(["b"]);
        expect(run.registry).toEqual(registry({ live: "b" }));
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
        expect(run.registry).toEqual(registry({ live: "b" }));
    });

    test("a tab closed during the update: the next start knows it as a failure, and still opens the data's build", () => {
        const during = beforeAttempt(registry({ live: "a", next: "b" }), { version: "b", migrateFrom: ["a"], candidate: true }, NOW);
        expect(during.failure).toMatchObject({ version: "b", reason: "error" });
        for (const stored of ["a", "b"]) {
            const run = runStart(during, engines({ stored }));
            expect({ step: run.step, live: run.registry.live }).toEqual({ step: { kind: "mount" }, live: stored });
        }
    });

    test("a download whose files are gone is forgotten, and the live build opens", () => {
        const run = runStart(registry({ live: "a", next: "b" }), engines({ stored: "a" }, { missing: ["b"] }));
        expect(run.step).toEqual({ kind: "mount" });
        expect(run.registry).toEqual(registry({ live: "a" }));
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
    });
});
