/**
 * The entry of a browser build that starts its engine (contract 1,
 * `../starter/contract.js`). Loading it starts nothing: the starter calls
 * `openEngine`, and a build whose engine stays away leaves nothing behind but this
 * module, once the starter ends its worker.
 */

import { announce } from "../starter/contract.js";
import { environment, makeCaller } from "./bridge.js";

const VERSION = globalThis.VOLODYSLAV_BUILD?.version ?? "";

/**
 * Start this build's engine worker, from this build's own folder, and ask it to open
 * the database, migrating only from a version in `migrateFrom`
 * (`backend/src/browser/engine_open.js`). The answer is `open`, `stayed` with the
 * stored version and why, or `crashed` when the worker stopped first, or was ended
 * because `signal` aborted before it answered, with the reason `storage-full` when it
 * failed on a write this browser's full storage refused.
 * @param {Array<string>} migrateFrom
 * @param {AbortSignal} [signal]
 */
async function openEngine(migrateFrom, signal) {
    const base = globalThis.VOLODYSLAV_BUILD?.base ?? __BASE_PATH__;
    const worker = new Worker(base + "engine-worker.js", { type: "module" });
    const call = makeCaller(worker);
    /** @type {Promise<Record<string, unknown>>} */
    const crashed = new Promise((resolve) => {
        worker.addEventListener("error", (event) => resolve({ status: "crashed", detail: event.message || "The engine stopped." }));
    });
    /** @type {() => void} */
    let stop = () => undefined;
    /** @type {Promise<Record<string, unknown>>} */
    const stopped = new Promise((resolve) => {
        stop = () => { worker.terminate(); resolve({ status: "crashed", detail: "The starter ended the engine." }); };
    });
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    /** @type {Promise<Record<string, unknown>>} */
    const answered = call({ type: "open", environment: environment(), migrateFrom })
        .then((answer) => ({ ...answer }), (error) => (error instanceof Error && error.name === "QuotaExceededError"
            ? { status: "crashed", reason: "storage-full", detail: "This browser's storage is full." }
            : { status: "crashed", detail: String(error) }));
    const answer = await Promise.race([answered, crashed, stopped]);
    // Once answered, the signal no longer ends the worker.
    signal?.removeEventListener("abort", stop);
    return { answer, call, build: VERSION, terminate: () => worker.terminate() };
}

announce("boot", VERSION, { openEngine });
