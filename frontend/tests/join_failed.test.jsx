/**
 * What a browser build says when a link did not open (`src/JoinFailed.jsx`), from the
 * engine's refusal as the page gets it (`src/engine/bridge.js`).
 */

import React from "react";
import { screen, fireEvent, render } from "@testing-library/react";
import "@testing-library/jest-dom";
import { makeCaller } from "../src/engine/bridge.js";
import { JoinFailed, joinFailureWords } from "../src/JoinFailed.jsx";
import { NoDiaryHere } from "../src/NoDiaryHere.jsx";

/**
 * A worker that refuses every message as the engine worker refuses a join.
 * @param {Record<string, unknown>} refusal
 */
function refusingWorker(refusal) {
    /** @type {Array<(event: { data: unknown }) => void>} */
    const listeners = [];
    return {
        addEventListener: (/** @type {string} */ _type, /** @type {(event: { data: unknown }) => void} */ listener) => { listeners.push(listener); },
        postMessage: (/** @type {{ id: number }} */ message) => {
            setTimeout(() => { for (const listener of listeners) listener({ data: { id: message.id, ok: false, ...refusal } }); }, 0);
        },
    };
}

describe("a link that did not open", () => {
    test("for want of vau.place says so, changes nothing and may be tried again", () => {
        const { words, retry, open } = joinFailureWords("unreachable", "GrantTransportError", "fetch failed");
        expect(words.join(" ")).toMatch(/couldn't reach vau\.place/);
        expect(words.join(" ")).toMatch(/Nothing was changed/);
        expect(words.join(" ")).not.toMatch(/fetch failed/);
        expect(retry).toBe(true);
        expect(open).toBe(false);
    });

    test("in a browser that holds a diary says what that means, and opens the diary", () => {
        const { words, retry, open } = joinFailureWords("already-joined", "JoinError", "this installation has already joined a Volodyslav folder");
        expect(words.join(" ")).toMatch(/already holds a Volodyslav diary/);
        expect(words.join(" ")).toMatch(/Don't clear this site's data/);
        expect(words.join(" ")).not.toMatch(/installation/);
        expect(retry).toBe(false);
        expect(open).toBe(true);
    });

    test("that expired or was used elsewhere says to make a new link", () => {
        for (const reason of ["expired", "used"]) {
            const { words, retry } = joinFailureWords(reason, "JoinError", "");
            expect(words.join(" ")).toMatch(/Make a new link/);
            expect(retry).toBe(false);
        }
    });

    test("for a full storage says so, and any other failure keeps its text", () => {
        expect(joinFailureWords("", "QuotaExceededError", "").words.join(" ")).toMatch(/storage is full/);
        expect(joinFailureWords("", "Error", "the link is malformed").words.join(" ")).toMatch(/the link is malformed/);
    });

    test("shows its buttons, which try again or open the diary", () => {
        const onRetry = jest.fn();
        const onOpen = jest.fn();
        const { rerender } = render(<JoinFailed reason="unreachable" name="" message="" onRetry={onRetry} onOpen={onOpen} />);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(onRetry).toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Open my diary" })).toBeNull();
        rerender(<JoinFailed reason="already-joined" name="JoinError" message="" onRetry={onRetry} onOpen={onOpen} />);
        fireEvent.click(screen.getByRole("button", { name: "Open my diary" }));
        expect(onOpen).toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    test("pasted where no diary is, is told in plain words from the engine's refusal", async () => {
        const call = makeCaller(refusingWorker({ error: "fetch failed", errorName: "GrantTransportError", reason: "unreachable" }));
        const join = async (/** @type {string} */ link) => { await call({ type: "join", link }); };
        render(<NoDiaryHere join={join} onJoined={jest.fn()} />);
        fireEvent.change(screen.getByLabelText("Invitation or restore link"), { target: { value: "https://vau.place/a/volodyslav/#k=abc" } });
        fireEvent.click(screen.getByRole("button", { name: "Open the link" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("couldn't reach vau.place");
        expect(screen.getByLabelText("Invitation or restore link")).toHaveValue("https://vau.place/a/volodyslav/#k=abc");
    });
});
