/**
 * The Web Lock that lets one tab only run an engine (`starter.js`,
 * `docs/specs/skrynia-browser-runtime.md`, "One engine per browser profile").
 */

const LOCK = "volodyslav-engine";
/**
 * The tab that held the lock marks itself in its own `sessionStorage`, so its next page
 * (a reload, the camera and back) waits this long for the lock its last page frees.
 * Any other tab takes the lock only when it is free at once.
 */
const TAB_MARK = "volodyslav-engine-tab";
const OWN_TAB_WAIT_MILLIS = 10000;

/** Whether this tab's last page held the lock. */
function heldByThisTab() {
    try { return globalThis.sessionStorage?.getItem(TAB_MARK) === "1"; } catch { return false; }
}

/** @param {boolean} held */
function markTab(held) {
    try {
        if (held) globalThis.sessionStorage?.setItem(TAB_MARK, "1");
        else globalThis.sessionStorage?.removeItem(TAB_MARK);
    } catch {
        // A browser that keeps no session storage only waits for no lock.
    }
}

/**
 * Take the lock and keep it for as long as this tab lives: at once, or within
 * `waitMillis`; `false` when another tab holds it.
 * @param {LockManager} locks
 * @param {number} waitMillis
 * @returns {Promise<boolean>}
 */
function takeLock(locks, waitMillis) {
    return new Promise((resolve) => {
        /** @param {Lock | null} lock */
        const hold = (lock) => {
            if (lock === null) { resolve(false); return undefined; }
            resolve(true);
            return new Promise(() => {});
        };
        if (waitMillis === 0) {
            locks.request(LOCK, { ifAvailable: true }, hold).catch(() => resolve(false));
            return;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), waitMillis);
        locks.request(LOCK, { signal: controller.signal }, (lock) => { clearTimeout(timer); return hold(lock); }).catch(() => resolve(false));
    });
}

/**
 * Take the lock for the life of this tab, and mark the tab as holding it: at once, or,
 * on the next page of a tab that held it, within `OWN_TAB_WAIT_MILLIS`; `false` when
 * another tab holds it.
 * @param {LockManager} locks
 * @returns {Promise<boolean>}
 */
export async function takeTabLock(locks) {
    const held = await takeLock(locks, heldByThisTab() ? OWN_TAB_WAIT_MILLIS : 0);
    markTab(held);
    return held;
}
