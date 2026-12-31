import React from "react";

/**
 * What a browser build shows when a link it was given did not open
 * (`docs/specs/skrynia-browser-runtime.md`, "Joining"): why, in plain words, what that
 * means for this browser, and what to do next. A link whose join may work later, as
 * when vau.place could not be reached, is kept, with a button that opens it again.
 */

const NEW_LINK = "Make a new link on one of your owner devices: open the Devices page there and, under “Add a device”, make an invitation link for this browser, or a restore link if it is to continue a device whose data was lost. Then open that link here.";

/**
 * The words for a link that did not open, and which buttons go with them: `retry` opens
 * the same link again, `open` shows the diary this browser already holds.
 * @param {string} reason - Why, as the engine said it (`engine/worker.js`, `joinRefusalOf`).
 * @param {string} name - The error's name.
 * @param {string} message - The error's own text, for a failure with no plain words.
 * @returns {{ words: Array<string>, retry: boolean, open: boolean }}
 */
export function joinFailureWords(reason, name, message) {
    if (reason === "unreachable") {
        return {
            words: [
                "Volodyslav couldn't reach vau.place, so the link was not opened yet. Nothing was changed in this browser.",
                "Check that this device is online, then try again. The link stays here until it opens.",
            ],
            retry: true, open: false,
        };
    }
    if (reason === "already-joined") {
        return {
            words: [
                "This browser already holds a Volodyslav diary, so this link was not used. A browser holds one diary, and the one here stays as it is.",
                "If you opened this link here before, your diary is already loaded: open it. If the link is meant for another device, open it there, or in another browser or browser profile on this device. Don't clear this site's data to make room for it: that deletes every entry saved in this browser that has not reached vau.place.",
            ],
            retry: false, open: true,
        };
    }
    if (reason === "expired") {
        return { words: ["This link has expired, so it can't be opened any more. Nothing was changed in this browser.", NEW_LINK], retry: false, open: false };
    }
    if (reason === "used") {
        return {
            words: ["This link was already opened in another browser or on another device, and a link adds only one. Nothing was changed in this browser.", NEW_LINK],
            retry: false, open: false,
        };
    }
    if (name === "QuotaExceededError") {
        return { words: ["This browser's storage is full, so the link could not be opened. Free some space on this device, then try again."], retry: true, open: false };
    }
    return { words: [`The link could not be opened: ${message}`, "Try again. If it fails again, make a new link."], retry: true, open: false };
}

/**
 * @param {{ reason: string, name: string, message: string, onRetry: () => void, onOpen: () => void }} props
 * @returns {React.JSX.Element}
 */
export function JoinFailed({ reason, name, message, onRetry, onOpen }) {
    const { words, retry, open } = joinFailureWords(reason, name, message);
    return (
        <div role="alert">
            {words.map((text) => <p key={text}>{text}</p>)}
            {retry && <button type="button" onClick={onRetry}>Try again</button>}
            {open && <button type="button" onClick={onOpen}>Open my diary</button>}
        </div>
    );
}
