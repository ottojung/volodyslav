/**
 * The Web Lock every engine worker holds for its whole life
 * (`docs/specs/skrynia-browser-runtime.md`, "One engine per browser profile"). A worker
 * asks for it as it starts and opens nothing before it holds it, and the browser frees
 * it only once the worker has ended. So no two engine workers ever touch the data at
 * once, whatever the timing of the pages that started them: a page reloaded during an
 * update, or "Skip for now", which ends a worker that may still be at work.
 */

export const ENGINE_WORKER_LOCK = "volodyslav-engine-worker";

/**
 * Ask for the lock at once, and keep it for the life of this worker: the answer settles
 * once it is held, and fails where the browser gives a worker no Web Locks.
 * @param {LockManager | undefined} locks
 * @returns {Promise<void>}
 */
export function holdWorkerLock(locks) {
    return new Promise((resolve, reject) => {
        if (locks === undefined || typeof locks.request !== "function") {
            reject(new Error("This browser gives the engine no Web Locks, so it cannot make sure that one engine only runs."));
            return;
        }
        locks.request(ENGINE_WORKER_LOCK, () => {
            resolve();
            return new Promise(() => {});
        }).catch(reject);
    });
}
