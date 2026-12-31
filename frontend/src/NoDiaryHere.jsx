import React, { useState } from "react";
import { joinRefusalOf } from "./engine/bridge.js";
import { joinFailureWords } from "./JoinFailed.jsx";

/**
 * What a browser build shows where this browser holds no diary
 * (`docs/specs/skrynia-local-storage-limit.md`, "A browser may delete it all"): a
 * browser that was never joined, one that deleted the site's data, or a page that
 * can't see a diary this device still holds elsewhere (an app on the Home Screen keeps
 * its data apart from Safari's page, as do other profiles and browsers). The app cannot
 * tell these apart, so the words cover each, and never say the data is gone for sure:
 * a restore link made for a copy still in use would stop it and lose its unsent
 * entries. With the steps and a field for the link.
 */

export const NO_DIARY_WORDS = [
    "This browser holds no Volodyslav diary.",
    "If you used Volodyslav in this browser before, the browser may have deleted what Volodyslav kept here. Browsers may do that to free space when a site is not allowed to keep its data. Every entry that had reached vau.place is still there; one that had not is gone.",
    "Or your diary is still here on this device, kept where this page can't see it: an app on the Home Screen or the Dock keeps its data apart from the browser's page, and so does another profile or another browser. If Volodyslav still holds your diary there, keep using it there, and to use Volodyslav here as well, open a new invitation link here. Don't make a restore link for that copy: the copy a restore link continues stops working, and what it had not sent to vau.place is lost.",
    "To start here, open the invitation link for this device. To load your diary into this browser again when its data was deleted: on another of your owner devices, open the Devices page, and under “Add a device” name this browser and choose under “Continues” this browser, whose data was lost. Press “Make restore link”, then open that link here, or paste it below.",
];

/** What is said while no link failed. @type {Array<string>} */
const NO_PROBLEM = [];

/**
 * @param {{ join: (link: string) => Promise<void>, onJoined: () => void }} props
 * @returns {React.JSX.Element}
 */
export function NoDiaryHere({ join, onJoined }) {
    const [link, setLink] = useState("");
    const [problem, setProblem] = useState(NO_PROBLEM);
    const [busy, setBusy] = useState(false);
    const open = async () => {
        setBusy(true);
        setProblem(NO_PROBLEM);
        const failed = await join(link.trim()).then(() => undefined, (/** @type {unknown} */ error) => error);
        setBusy(false);
        if (failed === undefined) {
            onJoined();
            return;
        }
        // Why, in plain words (`JoinFailed.jsx`); the link stays in the field to open again.
        const name = failed instanceof Error ? failed.name : "";
        const message = failed instanceof Error ? failed.message : String(failed);
        setProblem(joinFailureWords(joinRefusalOf(failed), name, message).words);
    };
    return (
        <div>
            {NO_DIARY_WORDS.map((text) => <p key={text}>{text}</p>)}
            <label htmlFor="join-link">Invitation or restore link</label>
            <input id="join-link" value={link} onChange={(event) => setLink(event.target.value)} />
            <button type="button" onClick={() => { void open(); }} disabled={busy || link.trim() === ""}>Open the link</button>
            {busy && <p>Opening the link and loading your diary from vau.place…</p>}
            {problem.length > 0 && <div role="alert">{problem.map((text) => <p key={text}>{text}</p>)}</div>}
        </div>
    );
}
