/**
 * The order a drop pass tries its candidates in (`docs/specs/skrynia-local-storage-limit.md`,
 * "What gets dropped, and when"): score = (days since last use + 1) × bytes, highest
 * first; items fetched back in the last 24 hours left out while their bytes stay within
 * a quarter of the limit, the oldest protections lapsing first; an item with no time
 * counted as first seen now.
 */

const { orderCandidates, FETCH_PROTECTION_MILLIS } = require("../src/generators/incremental_graph/storage_limit");
const { accessTimes } = require("../src/generators/incremental_graph/database");

const DAY = accessTimes.DAY_MILLIS;
const NOW = 20000 * DAY + 12 * 60 * 60 * 1000;
const TODAY = accessTimes.dayOfMillis(NOW);
const MB = 1000 * 1000;

/** @param {string} name @param {number} bytes */
function media(name, bytes) {
    return { kind: "media", item: accessTimes.mediaItemName(name), bytes, path: name };
}

/** @param {number} i @param {number} bytes */
function value(i, bytes) {
    const sha256 = String(i).padStart(64, "0");
    return { kind: "value", item: accessTimes.valueItemName(sha256), bytes, sha256 };
}

function freshTimes() {
    return accessTimes.accessTimesOfLevel({});
}

/** @param {Array<[string, number]>} used @param {Array<[string, number]>} [fetched] */
function stored(used, fetched = []) {
    return { used: new Map(used), fetched: new Map(fetched) };
}

describe("the order of a drop pass", () => {
    test("a big old photo goes first, then by score; small values only when nothing larger is left", () => {
        const oldPhoto = media("2026-11/01/e1/old.jpg", 3 * MB);
        const newPhoto = media("2026-12/20/e2/new.jpg", 3 * MB);
        const smalls = Array.from({ length: 100 }, (_, i) => value(i, 5000));
        const table = stored([
            [oldPhoto.item, TODAY - 30],
            [newPhoto.item, TODAY],
            ...smalls.map((s) => [s.item, TODAY - 365]),
        ]);
        const { order, firstSeen, protectedBytes } = orderCandidates({
            candidates: [...smalls, newPhoto, oldPhoto], stored: table, times: freshTimes(), nowMillis: NOW, limitBytes: 200 * MB,
        });
        expect(order[0]).toBe(oldPhoto);
        expect(order[1]).toBe(newPhoto);
        expect(order.slice(2).map((c) => c.kind)).toEqual(smalls.map(() => "value"));
        expect(firstSeen).toEqual([]);
        expect(protectedBytes).toBe(0);
    });

    test("ties keep one order, and the score multiplies age and size", () => {
        const a = value(1, 10000);
        const b = value(2, 1000);
        // b is ten times older and ten times smaller, but (days + 1) counts: 11 × 10000 > 101 × 1000.
        const { order } = orderCandidates({
            candidates: [b, a], stored: stored([[a.item, TODAY - 10], [b.item, TODAY - 100]]),
            times: freshTimes(), nowMillis: NOW, limitBytes: 200 * MB,
        });
        expect(order).toEqual([a, b]);
    });

    test("an item with no time counts as first seen now, and a use not yet written out as today", () => {
        const known = value(1, 5000);
        const unknown = value(2, 5000);
        const usedNow = value(3, 5000);
        const times = freshTimes();
        times.touch(usedNow.item);
        const { order, firstSeen } = orderCandidates({
            candidates: [unknown, usedNow, known],
            stored: stored([[known.item, TODAY - 3], [usedNow.item, TODAY - 300]]),
            times, nowMillis: NOW, limitBytes: 200 * MB,
        });
        expect(order[0]).toBe(known);
        expect(firstSeen).toEqual([unknown.item]);
    });

    test("an item fetched now is left out, even when it is the biggest", () => {
        const fetched = media("2026-01/01/e1/a.jpg", 30 * MB);
        const other = value(1, 5000);
        const times = freshTimes();
        times.noteFetched(fetched.item, NOW - 60 * 1000);
        const { order, protectedBytes } = orderCandidates({
            candidates: [fetched, other], stored: stored([[fetched.item, TODAY - 400], [other.item, TODAY]]),
            times, nowMillis: NOW, limitBytes: 200 * MB,
        });
        expect(order).toEqual([other]);
        expect(protectedBytes).toBe(30 * MB);
    });

    test("a fetch older than the protection window protects nothing", () => {
        const fetched = media("2026-01/01/e1/a.jpg", 30 * MB);
        const { order } = orderCandidates({
            candidates: [fetched], stored: stored([[fetched.item, TODAY - 2]], [[fetched.item, NOW - FETCH_PROTECTION_MILLIS - 1]]),
            times: freshTimes(), nowMillis: NOW, limitBytes: 200 * MB,
        });
        expect(order).toEqual([fetched]);
    });

    test("protected bytes past a quarter of the limit lapse, the oldest first", () => {
        const limit = 100 * MB;
        const oldest = media("2026-01/01/e1/a.jpg", 20 * MB);
        const middle = media("2026-01/02/e2/b.jpg", 20 * MB);
        const newest = media("2026-01/03/e3/c.jpg", 20 * MB);
        const times = freshTimes();
        times.noteFetched(oldest.item, NOW - 3 * 60 * 60 * 1000);
        // The table's fetch counts as well as one in memory.
        const table = stored([], [[middle.item, NOW - 2 * 60 * 60 * 1000], [newest.item, NOW - 60 * 60 * 1000]]);
        const { order, protectedBytes } = orderCandidates({
            candidates: [oldest, middle, newest], stored: table, times, nowMillis: NOW, limitBytes: limit,
        });
        // A quarter of the limit, 25 MB, keeps only the newest.
        expect(protectedBytes).toBe(20 * MB);
        expect(new Set(order)).toEqual(new Set([oldest, middle]));
    });

    test("one recent fetch too large to protect does not end the protection of older ones", () => {
        const limit = 100 * MB;
        const older = media("2026-01/01/e1/a.jpg", 10 * MB);
        const huge = media("2026-01/02/e2/b.jpg", 30 * MB);
        const times = freshTimes();
        times.noteFetched(older.item, NOW - 2 * 60 * 60 * 1000);
        times.noteFetched(huge.item, NOW - 60 * 60 * 1000);
        const { order, protectedBytes } = orderCandidates({
            candidates: [older, huge], stored: stored([]), times, nowMillis: NOW, limitBytes: limit,
        });
        expect(protectedBytes).toBe(10 * MB);
        expect(order).toEqual([huge]);
    });
});
