/**
 * What the app says of keeping the data on this device (`keep_data.js`): only what is
 * true for the engine it runs in.
 */

/** @typedef {import('./keep_data.js').BrowserEngine} BrowserEngine */
/** @typedef {import('./keep_data.js').KeepState} KeepState */

/** The button that asks the browser to keep the data. */
export const KEEP_BUTTON = "Keep my diary on this device";

export const KEPT_TEXT = "This browser keeps Volodyslav's data on this device: it does not delete it to free space.";

export const UNKNOWN_TEXT = "This browser does not say whether it may delete Volodyslav's data on this device to free space.";

/**
 * What may happen to the data, in this engine, while it is not kept.
 * @param {BrowserEngine} engine
 * @returns {Array<string>}
 */
export function riskWords(engine) {
    const may = "This browser may delete everything Volodyslav keeps on this device, without asking, when the device runs low on space.";
    if (engine === "firefox") return [may, "Firefox may also do it when Volodyslav keeps more than its share of this browser's storage, at the browser's next start, before Volodyslav opens."];
    if (engine === "webkit") return [may, "Safari may also do it after seven days of using Safari without opening Volodyslav."];
    return [may];
}

/**
 * What helps, in this engine, and once the browser was asked and did not allow it
 * (`refused`).
 * @param {BrowserEngine} engine
 * @param {KeepState} state
 * @param {boolean} [refused]
 * @returns {Array<string>}
 */
export function helpWords(engine, state, refused = false) {
    if (engine === "firefox") {
        if (state.denied || refused) {
            return ["Firefox did not allow it. If it showed no box to choose Allow in, keeping it is blocked for this site: click the icon left of the address, remove the block on storing data in persistent storage, then press the button below again."];
        }
        return [`Press “${KEEP_BUTTON}”, then choose Allow in the box Firefox shows.`];
    }
    if (engine === "chromium") {
        return [
            "Chrome and other Chromium browsers decide this by themselves, without asking. They keep the data of an installed app: install Volodyslav with Install in the address bar or in the browser's menu, then press the button below there.",
        ];
    }
    if (engine === "webkit") {
        return [
            "Safari keeps the data of an app on the Home Screen: press Share, then Add to Home Screen (on a Mac: File, then Add to Dock), and use Volodyslav from there. That app keeps its data apart from this page's, so open a new invitation link for it there.",
        ];
    }
    return [`Look in this browser's settings for a way to let this site keep its data, then press “${KEEP_BUTTON}”.`];
}

/** What Settings says when the browser was asked and did not allow it. */
export const REFUSED_TEXT = "This browser did not allow it.";
