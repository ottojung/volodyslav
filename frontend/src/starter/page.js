/**
 * What the starter page says (`starter.js`, `docs/specs/skrynia-browser-runtime.md`,
 * "Installing and updating the app"): its words, and how it shows them in place of the
 * app or above it.
 */

/** The note that this browser's storage refused a write, shown above the app. */
const STORAGE_NOTE = "volodyslav-storage-note";

/** Clearing this site's data is never the way to free space: it deletes entries. */
const KEEP_SITE_DATA = "Do not clear this site's data to make room: that deletes every entry saved in this browser that has not reached vau.place yet.";

export const WORDS = {
    noLocks: "This browser cannot make sure Volodyslav runs in one tab only, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    elsewhere: "Volodyslav is open in another tab. To use it in this tab instead, close the other one, then press the button.",
    useHere: "Use it here",
    noCaches: "This browser cannot keep Volodyslav's files, so it does not start here. Open it in a current version of Chrome, Firefox or Safari.",
    firstOffline: "Volodyslav could not be fetched from vau.place. Press Try again once this browser is online.",
    updating: "Updating Volodyslav to a new version…",
    updatingLong: "This is taking a while. You can skip the update for now: this version opens as it is, with every entry, and the update is tried again later.",
    openingLong: "Volodyslav is taking a long time to open. It may still open: wait a little, or press Try again to start it afresh. Nothing is lost either way.",
    skip: "Skip for now",
    tryAgain: "Try again",
    looking: "Volodyslav is looking for a new version on vau.place, and starts again as soon as that is done.",
    lookingForFix: "Volodyslav looks for a fixed version on vau.place, and tries it when you press Try again.",
    storageFull: "This browser's storage for Volodyslav is full. Volodyslav opens as it is, but it may fail to save new entries, and it cannot download a new version. Free some space on this device, or set a lower storage limit in Settings. " + KEEP_SITE_DATA,
    storageFullStart: [
        "Volodyslav could not start: this browser's storage is full, and opening Volodyslav needed to write to it. Nothing was changed or lost.",
        "Free some space on this device, for example by deleting files or apps you no longer need, then press Try again. " + KEEP_SITE_DATA,
    ],
    noRoomForFix: "A new version could not be downloaded: this browser's storage is full. Free some space on this device, for example by deleting files or apps you no longer need, then press Try again. " + KEEP_SITE_DATA,
    storageFullRead: [
        "Volodyslav could not start: this browser's storage for Volodyslav is full, so full that the browser refused even to read the app's own files. Nothing was changed or lost.",
        "Free some space on this device, for example by deleting files or apps you no longer need, then press Try again. " + KEEP_SITE_DATA,
    ],
};

/**
 * What the page says when the screens of the data's build did not load: plain words,
 * and the browser's own text only as a details line.
 * @param {string} version
 * @param {unknown} error
 * @returns {Array<string>}
 */
export function screensFailedWords(version, error) {
    return [
        `Volodyslav could not start: the screens of this version (${version}) did not load. Nothing saved is lost.`,
        WORDS.lookingForFix,
        `Details: ${String(error)}`,
    ];
}

/**
 * What the page says when nothing could start, for a reason given in `detail`.
 * @param {string} detail
 * @returns {Array<string>}
 */
export function startFailedWords(detail) {
    return ["Volodyslav could not start: " + detail, WORDS.lookingForFix];
}

/** The last way on when vau.place no longer has the files of the data's version. */
const RESTORE_LINK_WAY = "Only if vau.place no longer has them: the data can be loaded into this browser again from another owner device, with a restore link, after clearing this site's data here. Clearing this site's data deletes every entry saved in this browser that has not reached vau.place yet, so do it only when the restore link is ready.";

/**
 * What the page says when the build of the version the data is at is in this browser,
 * but its list of files can't be read here and could not be fetched again from
 * vau.place to check them: the files are here, only not checked.
 * @param {string} version
 * @returns {Array<string>}
 */
export function uncheckedWords(version) {
    return [
        `This browser's data was last opened by Volodyslav ${version}. The app's files of that version are in this browser, but this browser's copy of them needs checking against vau.place, which could not be done.`,
        "Nothing is opened or changed until then, and nothing saved is lost. Press Try again once this browser is online.",
        RESTORE_LINK_WAY,
    ];
}

/** @param {string} version */
export function missingWords(version) {
    return [
        `This browser's data was last opened by Volodyslav ${version}, and the app's files of that version are neither in this browser nor could be fetched from vau.place.`,
        "Nothing is opened or changed until they are here. Press Try again once this browser is online, and they are fetched from vau.place.",
        RESTORE_LINK_WAY,
    ];
}

/**
 * What the page says when the data a restore link brings is at a version this browser
 * can't open: that version's app files are neither here nor on vau.place, and only they
 * restore it. Nothing was written, so this browser holds no entries yet.
 * @param {string} version
 */
export function linkMissingWords(version) {
    return [
        `The restore link's data is at Volodyslav ${version}, a version this browser can't open: the app's files of that version are neither in this browser nor could be fetched from vau.place. Nothing was opened or changed, and the data stays on vau.place.`,
        "If this browser is offline, or vau.place could not be reached, press Try again once it is online.",
        "Otherwise this restore link can't be opened here. This browser holds no entries yet, so clearing this site's data loses nothing: clear it, then open a plain invitation link (not a restore link) made on an owner device.",
    ];
}

/**
 * The names a browser gives a write it refused for want of space: Firefox's Cache
 * Storage fails one with a file error, and may fail even a read of its list so, when
 * the site is over its share (as `backend/src/storage_full.js` knows them).
 */
const QUOTA_NAMES = ["QuotaExceededError", "NS_ERROR_FILE_NO_DEVICE_SPACE", "NS_ERROR_DOM_QUOTA_EXCEEDED_ERR"];

/** The results of Firefox's file and quota errors, which its exceptions carry. */
const QUOTA_RESULTS = [0x80520010, 0x80530016];

/** How deep a chain of causes is followed. */
const MAX_CAUSES = 8;

/**
 * Whether `error` itself is a full storage's refusal. Firefox throws its own exceptions,
 * which are not `Error` objects, so their name, their result and their text count too.
 * @param {object} error
 * @returns {boolean}
 */
function isOwnQuotaError(error) {
    if ("name" in error && typeof error.name === "string" && QUOTA_NAMES.includes(error.name)) return true;
    if ("result" in error && typeof error.result === "number" && QUOTA_RESULTS.includes(error.result)) return true;
    let text = "";
    try {
        text = String(error);
    } catch {
        return false;
    }
    return QUOTA_NAMES.some((name) => text.includes("(" + name + ")"));
}

/**
 * Whether `error`, or an error it was caused by, is a full storage's refusal.
 * @param {unknown} error
 */
export function isQuotaError(error) {
    let current = error;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
        if (current === null || typeof current !== "object") return false;
        if (isOwnQuotaError(current)) return true;
        current = "cause" in current ? current.cause : undefined;
    }
    return false;
}

/**
 * Say above the app that this browser's storage refused a write, once.
 * @param {HTMLElement} element
 * @param {unknown} error
 */
export function noteStorage(element, error) {
    if (document.getElementById(STORAGE_NOTE) !== null) return;
    const note = document.createElement("p");
    note.id = STORAGE_NOTE;
    note.setAttribute("role", "status");
    note.textContent = isQuotaError(error) ? WORDS.storageFull : `Volodyslav could not write to this browser's storage (${String(error)}). It opens as it is, but it may not keep what it learned about updates.`;
    element.before(note);
}

/**
 * Show plain words in place of the app, with a button if `button` is given.
 * @param {HTMLElement} element
 * @param {Array<string>} paragraphs
 * @param {{ label: string, onClick: () => void }} [button]
 */
export function show(element, paragraphs, button) {
    element.replaceChildren(...paragraphs.map((text) => {
        const paragraph = document.createElement("p");
        paragraph.textContent = text;
        return paragraph;
    }));
    if (button !== undefined) {
        const control = document.createElement("button");
        control.textContent = button.label;
        control.addEventListener("click", button.onClick);
        element.appendChild(control);
    }
}
