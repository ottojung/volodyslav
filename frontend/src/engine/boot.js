/**
 * The entry of a browser build that starts its engine (contract 1,
 * `../starter/contract.js`). Loading it starts nothing: the starter calls
 * `openEngine`, and a build whose engine stays away leaves nothing behind but this
 * module, once the starter ends its worker.
 */

import { announce } from "../starter/contract.js";
import { environment, makeCaller } from "./bridge.js";
import storageFull from "../../../backend/src/storage_full.js";

const VERSION = globalThis.VOLODYSLAV_BUILD?.version ?? "";

/** The names a full storage's refusal goes by, as a worker that stopped may only say them. */
const STORAGE_FULL_WORDS = /QuotaExceededError|NS_ERROR_FILE_NO_DEVICE_SPACE|NS_ERROR_DOM_QUOTA_EXCEEDED_ERR/;

/** What the starter is told of an engine that could not open for a full storage. */
const STORAGE_FULL_ANSWER = { status: "crashed", reason: "storage-full", detail: "This browser's storage is full." };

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
        worker.addEventListener("error", (event) => {
            const message = typeof event.message === "string" ? event.message : "";
            // Plain words, with the browser's own text only in brackets. A worker that
            // stops before it answers leaves the data as it was, or switched whole
            // (`engine_open.js`), so nothing saved is lost.
            const detail = `The engine of Volodyslav ${VERSION} stopped as it started` + (message === "" ? "." : ` (${message}).`) + " Nothing saved is lost.";
            resolve(STORAGE_FULL_WORDS.test(message) ? STORAGE_FULL_ANSWER : { status: "crashed", detail });
        });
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
    // The worker refuses to open when its own version is not this entry's.
    const answered = call({ type: "open", environment: environment(), migrateFrom, version: VERSION })
        .then((answer) => ({ ...answer }), (error) => (storageFull.isStorageFullError(error)
            ? STORAGE_FULL_ANSWER
            : { status: "crashed", detail: String(error) }));
    const answer = await Promise.race([answered, crashed, stopped]);
    // Once answered, the signal no longer ends the worker.
    signal?.removeEventListener("abort", stop);
    return { answer, call, build: VERSION, terminate: () => worker.terminate() };
}

announce("boot", VERSION, { openEngine });
