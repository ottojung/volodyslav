/**
 * Whether this page joined this browser just now (`../browser_main.jsx`), so the home
 * screen asks whether the browser may keep the diary (`../KeepDataNotice.jsx`). A join
 * whose data is at another version starts the app again (`worker.js`); the page that
 * then shows the app learns of the join from the tab's session storage, once.
 */

const KEPT = "volodyslav-joined-now";

/** @returns {boolean} */
function takeKept() {
    try {
        const kept = globalThis.sessionStorage?.getItem(KEPT) === "1";
        globalThis.sessionStorage?.removeItem(KEPT);
        return kept;
    } catch {
        return false;
    }
}

let joined = takeKept();

/** Note that this page joined this browser. */
export function markJoinedNow() {
    joined = true;
}

/** Note that this tab joined this browser, for the page the app starts again with. */
export function markJoinedBeforeRestart() {
    try {
        globalThis.sessionStorage?.setItem(KEPT, "1");
    } catch {
        // A tab that keeps no session storage is not asked again.
    }
}

/** @returns {boolean} */
export function joinedNow() {
    return joined;
}
