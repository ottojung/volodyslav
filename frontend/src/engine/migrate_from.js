/**
 * The versions an engine may migrate the data from (`docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app").
 */

import { isOlder } from "../starter/choose.js";

/**
 * Of the versions the starter lists, those whose name proves them older than this
 * build's own version `own`, by the very function the starter chooses an update with
 * (`isOlder`), so the engine moves the data neither to an older build nor to one whose
 * order is not known, whatever it is asked.
 * @param {unknown} listed
 * @param {string} own
 * @returns {Array<string>}
 */
export function migrateFromOf(listed, own) {
    if (!Array.isArray(listed)) return [];
    return listed.filter((version) => typeof version === "string" && isOlder(version, own));
}
