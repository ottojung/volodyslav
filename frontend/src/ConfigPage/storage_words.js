/**
 * The plain words Settings' storage section uses (`docs/specs/skrynia-local-storage-limit.md`,
 * "Over the limit, and a warning", "When things go wrong", "Memory").
 */

/** @typedef {import('./storage_api.js').LastPass} LastPass */

const MEGABYTE = 1000 * 1000;

/** The interface text of the memory setting, as the spec gives it. */
export const MEMORY_TEXT = "This caps what Volodyslav keeps in memory to go faster. " +
    "One large operation, such as an update of the app's data format, can need more for a while.";

/**
 * Why the browser's own figure is usually smaller than Volodyslav's: the limit counts
 * bytes as Volodyslav writes them, and the browser compresses what it stores.
 */
export const UNCOMPRESSED_TEXT = "The limit counts what Volodyslav stores before the browser compresses it, " +
    "so the browser's own figure is usually smaller, often by half or more for text.";

/** What Settings says of items that could not come back from vau.place. */
export const LOST_TEXT = "Some older data kept on vau.place for this browser can't be read back.";

/**
 * What Settings says of damaged values rows (`value_cache/mend.js`): what they hold
 * back, and that mending them loses nothing.
 * @param {number} count
 * @param {boolean} deletesStopped - Whether one of them stops every delete.
 * @returns {string}
 */
export function damagedRowsText(count, deletesStopped) {
    const one = count === 1;
    const found = one
        ? "Volodyslav found 1 damaged item in what this browser stores."
        : "Volodyslav found " + String(count) + " damaged items in what this browser stores.";
    const until = one ? "Until it is mended" : "Until they are mended";
    const cost = deletesStopped
        ? until + ", Volodyslav moves nothing to vau.place and deletes nothing it no longer needs, so what it stores keeps growing."
        : until + ", the data " + (one ? "it points" : "they point") + " to stays on this device.";
    return found + " " + cost + " Mending writes " + (one ? "it" : "them") + " again from your history, so nothing is lost.";
}

/**
 * What Settings says after a mend.
 * @param {{ mended: number, left: number, needsReset: number }} result
 * @returns {string}
 */
export function mendResultText(result) {
    const mended = result.mended === 1 ? "Mended 1 item." : "Mended " + String(result.mended) + " items.";
    const later = result.left - result.needsReset;
    const laterText = later <= 0 ? "" : " " + String(later) + (later === 1 ? " item" : " items") +
        " could not be mended now. Try again when this browser is online.";
    const resetText = result.needsReset <= 0 ? "" : " " + needsResetText(result.needsReset);
    return mended + laterText + resetText;
}

/**
 * What Settings says of damaged items the Mend button cannot write again: values made of
 * many changes, such as the entry list, which only the whole history rebuilds.
 * @param {number} count
 * @returns {string}
 */
export function needsResetText(count) {
    const one = count === 1;
    return (one ? "1 item holds" : String(count) + " items hold") +
        " data made of many changes, such as your list of entries, which mending can't write again from one record. " +
        "Your entries are not lost: they are in your history. To mend " + (one ? "it" : "them") +
        ", load everything again into this browser:";
}

/** What is safe, when everything this browser saved is on vau.place. */
export const ALL_SENT_TEXT = "Everything this browser saved is on vau.place, so your entries are safe there.";

/** What Settings says when it could not tell what is not on vau.place yet. */
export const UNSENT_UNKNOWN_TEXT = "Volodyslav could not tell whether everything this browser saved is on vau.place, " +
    "so some of it may exist only here. Keep this browser open and online until a sync succeeds, " +
    "and do not clear this site's data before this section says that everything is on vau.place.";

/**
 * What is not safe yet, when some of what this browser saved is not on vau.place.
 * @param {number} unsentBytes
 * @returns {string}
 */
export function unsentLostText(unsentBytes) {
    return sizeTextAtStart(unsentBytes) + " that this browser saved is not on vau.place yet, and exists only here. " +
        "Keep this browser open and online until a sync sends it, and do not clear this site's data before then.";
}

/** How to load everything again into this browser: the steps that work today. */
export const RESET_STEPS = [
    "Wait until this section says that everything this browser saved is on vau.place.",
    "On another owner device, open the Devices page and under “Add a device” choose that it continues this browser, " +
        "then press “Make restore link”. Tick “It can add and disconnect devices too” if this browser could.",
    "In this browser, clear this site's data.",
    "Open the restore link here.",
];

/** What the steps cost, and what to do when there is no other owner device. */
export const RESET_WARNING = "Anything saved in this browser after the restore link is made is lost, so save nothing here in between. " +
    "A browser can't make a restore link for itself: if this is your only owner device, first add a second owner device " +
    "on the Devices page, and make the link there.";

/**
 * A size in plain words: "850 KB", "4.2 MB", "180 MB"; a size that is not zero never
 * reads as "0 KB", but "under 1 KB".
 * @param {number} bytes
 * @returns {string}
 */
export function sizeText(bytes) {
    if (bytes > 0 && bytes < 500) return "under 1 KB";
    if (bytes < MEGABYTE) return String(Math.max(0, Math.round(bytes / 1000))) + " KB";
    const megabytes = bytes / MEGABYTE;
    return (megabytes < 10 ? megabytes.toFixed(1) : String(Math.round(megabytes))) + " MB";
}

/**
 * `sizeText` at the start of a sentence: "Under 1 KB", "850 KB".
 * @param {number} bytes
 * @returns {string}
 */
export function sizeTextAtStart(bytes) {
    const text = sizeText(bytes);
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A whole number of megabytes typed by the person, or `undefined`.
 * @param {string} text
 * @returns {number | undefined}
 */
export function parseMegabytes(text) {
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const megabytes = Number(trimmed);
    return Number.isSafeInteger(megabytes * MEGABYTE) && megabytes > 0 ? megabytes * MEGABYTE : undefined;
}

/**
 * @param {number} bytes
 * @returns {string}
 */
export function megabytesOf(bytes) {
    return String(Math.round(bytes / MEGABYTE));
}

/** @type {Record<string, string>} */
const OVER_REASONS = {
    "offline": "This browser is offline, so nothing can be moved to vau.place until it is back online.",
    "not-joined": "This browser is not connected to vau.place yet, so nothing can be moved there.",
    "no-cache-folder": "This browser has no space of its own on vau.place yet. An owner device gives it one on the Devices page, with “Add cache folder”.",
    "cache-unreachable": "vau.place did not answer when Volodyslav tried to move data there. It tries again in a few minutes.",
    "cache-full": "The space this browser may use on vau.place is full, so what is left stays on this device. " +
        "Giving a browser more space there is not built yet.",
    "cache-refused": "vau.place no longer lets this browser use its space there, so nothing more can be moved to it. " +
        "An owner device can check this browser on the Devices page.",
    "nothing-left": "Everything that can be moved to vau.place has been moved. What is left was used recently or must stay on this device.",
    "again-soon": "More is stored than Volodyslav counted on when it made room, so it makes room again within a minute.",
    "recently-opened": "Data opened in the last day stays on this device for a while, and it does not fit under the limit now. " +
        "It can be moved to vau.place again a day after it was opened.",
    "unsent": "Some data is not on vau.place yet. It stays on this device until a sync sends it.",
    "pending": "Volodyslav moves older data to vau.place within a few minutes.",
};

/**
 * Why what must stay on this device does not fit, in plain words, and what to do.
 * @param {number | undefined} minimumLimitBytes - The smallest limit Settings accepts.
 * @returns {string}
 */
function floorText(minimumLimitBytes) {
    const raise = minimumLimitBytes === undefined
        ? "Raise the limit."
        : "Raise the limit to at least " + megabytesOf(minimumLimitBytes) + " MB.";
    return "What must stay on this device is more than the limit leaves room for: the newest part of your " +
        "history, what Volodyslav keeps to find its way around your data, and what it needs to work offline. " +
        "None of it can be moved to vau.place, so the limit is too small for it. " + raise;
}

/**
 * Why the total is over the limit, in one sentence or two.
 * @param {string} reason
 * @param {number} [minimumLimitBytes] - The smallest limit Settings accepts, for the floor.
 * @returns {string}
 */
export function overReasonText(reason, minimumLimitBytes) {
    if (reason === "floor") return floorText(minimumLimitBytes);
    return OVER_REASONS[reason] ?? "Volodyslav could not move enough data to vau.place.";
}

/**
 * How long ago something happened, in plain words.
 * @param {number} millis
 * @returns {string}
 */
function agoText(millis) {
    const minutes = Math.round(millis / 60000);
    if (minutes < 1) return "just now";
    if (minutes === 1) return "a minute ago";
    if (minutes < 60) return String(minutes) + " minutes ago";
    const hours = Math.round(minutes / 60);
    return hours === 1 ? "an hour ago" : String(hours) + " hours ago";
}

/**
 * What the last drop pass did, in plain words.
 * @param {LastPass | undefined} lastPass
 * @param {number} nowMillis
 * @returns {string}
 */
export function lastPassText(lastPass, nowMillis) {
    if (lastPass === undefined) {
        return "Volodyslav has not needed to move anything to vau.place since the app was opened.";
    }
    const when = agoText(nowMillis - lastPass.atMillis);
    const moved = lastPass.droppedCount === 0
        ? "it moved nothing to vau.place"
        : "it moved " + String(lastPass.droppedCount) + (lastPass.droppedCount === 1 ? " item" : " items") +
            " (" + sizeText(lastPass.droppedBytes) + ") to vau.place";
    const sentence = "Volodyslav last made room " + when + ": " + moved + ", and what it stores went from " +
        sizeText(lastPass.before) + " to " + sizeText(lastPass.after) + ".";
    if (lastPass.stopped === undefined || lastPass.stopped === "nothing-left") return sentence;
    return sentence + " " + overReasonText(lastPass.stopped);
}

/**
 * @param {number} count
 * @returns {string}
 */
export function lostCountText(count) {
    return count === 1 ? "1 item can't be read back." : String(count) + " items can't be read back.";
}
