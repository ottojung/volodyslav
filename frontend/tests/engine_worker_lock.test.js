/**
 * The Web Lock an engine worker holds for its whole life (`src/engine/worker_lock.js`):
 * a second worker holds it only once the first has ended.
 */

import { ENGINE_WORKER_LOCK, holdWorkerLock } from "../src/engine/worker_lock.js";

/** An exclusive lock manager whose holders end only when `end` is called, as a worker ends. */
function fakeLocks() {
    /** @type {Array<() => void>} */
    const waiting = [];
    let held = false;
    const names = [];
    const grant = () => {
        const next = waiting.shift();
        if (next !== undefined) { held = true; next(); }
    };
    return {
        names,
        end: () => { held = false; grant(); },
        request: (/** @type {string} */ name, /** @type {() => Promise<void>} */ callback) => {
            names.push(name);
            waiting.push(() => { callback(); });
            if (!held) grant();
            return new Promise(() => {});
        },
    };
}

describe("the engine worker's lock", () => {
    test("is held by one worker at a time, the next one only once the first ended", async () => {
        const locks = fakeLocks();
        let second = false;
        await holdWorkerLock(locks);
        const later = holdWorkerLock(locks).then(() => { second = true; });
        await Promise.resolve();
        expect(second).toBe(false);
        locks.end();
        await later;
        expect(second).toBe(true);
        expect(locks.names).toEqual([ENGINE_WORKER_LOCK, ENGINE_WORKER_LOCK]);
    });

    test("fails where the browser gives a worker no Web Locks", async () => {
        await expect(holdWorkerLock(undefined)).rejects.toThrow(/no Web Locks/);
    });
});
