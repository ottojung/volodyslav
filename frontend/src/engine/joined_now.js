/**
 * Whether this page joined this browser just now (`../browser_main.jsx`), so the home
 * screen asks whether the browser may keep the diary (`../KeepDataNotice.jsx`).
 */

let joined = false;

/** Note that this page joined this browser. */
export function markJoinedNow() {
    joined = true;
}

/** @returns {boolean} */
export function joinedNow() {
    return joined;
}
