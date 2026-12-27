/**
 * The engine starts in a tab only while that tab holds the Web Lock, and never in a
 * browser without Web Locks (`docs/specs/skrynia-browser-runtime.md`, "One engine per
 * browser profile").
 */

import { startEngine } from "../src/engine/bridge.js";

/** @param {unknown} locks */
function setLocks(locks) {
    Object.defineProperty(globalThis.navigator, "locks", { value: locks, configurable: true });
}

describe("startEngine", () => {
    const worker = jest.fn();

    beforeEach(() => {
        worker.mockClear();
        globalThis.Worker = worker;
    });

    afterEach(() => {
        setLocks(undefined);
        delete globalThis.Worker;
    });

    test("refuses to start in a browser without Web Locks", async () => {
        setLocks(undefined);
        expect(await startEngine()).toEqual({ status: "no-locks" });
        expect(worker).not.toHaveBeenCalled();
    });

    test("reports another tab when the lock is held elsewhere", async () => {
        const request = jest.fn((_name, _options, callback) => callback(null));
        setLocks({ request });
        expect(await startEngine()).toEqual({ status: "elsewhere" });
        expect(request).toHaveBeenCalledWith("volodyslav-engine", { ifAvailable: true }, expect.any(Function));
        expect(worker).not.toHaveBeenCalled();
    });
});
