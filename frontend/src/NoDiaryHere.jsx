import React, { useState } from "react";

/**
 * What a browser build shows where this browser holds no diary
 * (`docs/specs/skrynia-local-storage-limit.md`, "A browser may delete it all"): a
 * browser that was never joined, or one that deleted the site's data. The app cannot
 * tell the two apart, as such a browser deletes every mark it could have kept, so the
 * words cover both, with the steps and a field for the link.
 */

export const NO_DIARY_WORDS = [
    "This browser holds no Volodyslav diary.",
    "If you used Volodyslav in this browser before, the browser has deleted what Volodyslav kept here. Browsers may do that to free space when a site is not allowed to keep its data. Every entry that had reached vau.place is still there; one that had not is gone.",
    "To start here, open the invitation link for this device. To load your diary into this browser again: on another of your owner devices, open the Devices page, and under “Add a device” name this browser and choose under “Continues” this browser, whose data was lost. Press “Make restore link”, then open that link here, or paste it below.",
];

/**
 * @param {{ join: (link: string) => Promise<void>, onJoined: () => void }} props
 * @returns {React.JSX.Element}
 */
export function NoDiaryHere({ join, onJoined }) {
    const [link, setLink] = useState("");
    const [problem, setProblem] = useState("");
    const [busy, setBusy] = useState(false);
    const open = async () => {
        setBusy(true);
        setProblem("");
        const failed = await join(link.trim()).then(() => undefined, (error) => String(error));
        setBusy(false);
        if (failed === undefined) onJoined();
        else setProblem(failed);
    };
    return (
        <div>
            {NO_DIARY_WORDS.map((text) => <p key={text}>{text}</p>)}
            <label htmlFor="join-link">Invitation or restore link</label>
            <input id="join-link" value={link} onChange={(event) => setLink(event.target.value)} />
            <button type="button" onClick={() => { void open(); }} disabled={busy || link.trim() === ""}>Open the link</button>
            {problem !== "" && <p role="alert">{problem}</p>}
        </div>
    );
}
