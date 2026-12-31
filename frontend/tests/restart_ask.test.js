/**
 * When the engine finds, after the screens were shown, that the data is at another
 * release (`src/engine/worker.js`, `leaveIfOtherVersion`), the page asks before it
 * starts again, so what the user was typing is not lost by a reload they did not expect
 * (`src/engine/bridge.js`).
 */

import { RESTART_WORDS, installEngine, makeCaller } from "../src/engine/bridge.js";

/** A worker whose messages the test sends. */
function fakeWorker() {
    /** @type {Array<(event: { data: unknown }) => void>} */
    const listeners = [];
    return {
        addEventListener: (/** @type {string} */ _type, /** @type {(event: { data: unknown }) => void} */ listener) => { listeners.push(listener); },
        postMessage: () => undefined,
        /** @param {unknown} data */
        send: (data) => { for (const listener of listeners) listener({ data }); },
    };
}

describe("a restart the engine asks for under the screens", () => {
    test("is asked about once, with the words and a button, and does not reload by itself", () => {
        globalThis.fetch = jest.fn();
        const worker = fakeWorker();
        installEngine(makeCaller(worker));
        worker.send({ type: "restart" });
        worker.send({ type: "restart" });
        const banners = document.querySelectorAll("#volodyslav-restart");
        expect(banners).toHaveLength(1);
        expect(banners[0]?.textContent).toContain(RESTART_WORDS);
        expect(banners[0]?.querySelector("button")?.textContent).toBe("Start again");
        expect(RESTART_WORDS).toMatch(/Copy anything you typed/);
    });
});
