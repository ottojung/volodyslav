/**
 * Whether this browser may delete the diary's data, and asking it not to
 * (`src/engine/keep_data.js`, `src/KeepDataNotice.jsx`), and what a browser with no
 * diary shows (`src/NoDiaryHere.jsx`).
 */

import React from "react";
import { screen, fireEvent, render, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { renderWithProviders } from "./renderWithProviders.jsx";
import { askToKeep, engineOf, readKeepState } from "../src/engine/keep_data.js";
import { KEEP_BUTTON, KEPT_TEXT, REFUSED_TEXT, UNKNOWN_TEXT, helpWords, riskWords } from "../src/engine/keep_words.js";
import { KeepDataNotice } from "../src/KeepDataNotice.jsx";
import { NO_DIARY_WORDS, NoDiaryHere } from "../src/NoDiaryHere.jsx";

const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0";
const CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const IPHONE_FIREFOX = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15";

const realUserAgent = globalThis.navigator.userAgent;

/**
 * This browser as each test sets it: what `persisted` answers, what `persist` grants,
 * and the permission's state.
 * @param {{ persisted?: boolean, grants?: boolean, permission?: string, userAgent?: string }} browser
 */
function setBrowser(browser) {
    const state = { persisted: browser.persisted ?? false };
    const storage = {
        persisted: jest.fn(async () => state.persisted),
        persist: jest.fn(async () => { if (browser.grants === true) state.persisted = true; return state.persisted; }),
    };
    Object.defineProperty(globalThis.navigator, "storage", { value: storage, configurable: true });
    const permissions = { query: jest.fn(async () => ({ state: browser.permission ?? "prompt" })) };
    Object.defineProperty(globalThis.navigator, "permissions", { value: permissions, configurable: true });
    Object.defineProperty(globalThis.navigator, "userAgent", { value: browser.userAgent ?? FIREFOX, configurable: true });
    return storage;
}

afterEach(() => {
    delete globalThis.navigator.storage;
    delete globalThis.navigator.permissions;
    Object.defineProperty(globalThis.navigator, "userAgent", { value: realUserAgent, configurable: true });
});

describe("the browser engine", () => {
    test("is told by its user agent, and every browser on an iPhone is WebKit", () => {
        expect(engineOf(FIREFOX)).toBe("firefox");
        expect(engineOf(CHROME)).toBe("chromium");
        expect(engineOf(SAFARI)).toBe("webkit");
        expect(engineOf(IPHONE_FIREFOX)).toBe("webkit");
        expect(engineOf("curl/8")).toBe("other");
    });

    test("each says only what is true for it", () => {
        expect(riskWords("firefox").join(" ")).toContain("at the browser's next start");
        expect(riskWords("chromium").join(" ")).not.toContain("next start");
        expect(riskWords("webkit").join(" ")).toContain("seven days");
        expect(helpWords("firefox", { persisted: false, denied: false }).join(" ")).toContain("choose Allow");
        expect(helpWords("firefox", { persisted: false, denied: true }).join(" ")).toContain("remove the block");
        expect(helpWords("firefox", { persisted: false, denied: false }, true).join(" ")).toContain("remove the block");
        expect(helpWords("chromium", { persisted: false, denied: false }).join(" ")).toContain("install Volodyslav");
        expect(helpWords("webkit", { persisted: false, denied: false }).join(" ")).toContain("Add to Home Screen");
    });
});

describe("keeping the data", () => {
    test("reads whether the browser keeps it, and whether keeping it was refused", async () => {
        setBrowser({ persisted: false, permission: "denied" });
        expect(await readKeepState()).toEqual({ persisted: false, denied: true });
        setBrowser({ persisted: true });
        expect(await readKeepState()).toEqual({ persisted: true, denied: false });
        delete globalThis.navigator.storage;
        delete globalThis.navigator.permissions;
        expect(await readKeepState()).toEqual({ persisted: undefined, denied: false });
        expect(await askToKeep()).toBeUndefined();
    });

    test("in Settings: the risk, what is not on vau.place yet, and the button, which asks the browser", async () => {
        const storage = setBrowser({ persisted: false, grants: true });
        renderWithProviders(<KeepDataNotice unsentText="850 KB that this browser saved is not on vau.place yet." />);
        expect(await screen.findByText(riskWords("firefox")[0])).toBeInTheDocument();
        expect(screen.getByText("850 KB that this browser saved is not on vau.place yet.")).toBeInTheDocument();
        expect(storage.persist).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: KEEP_BUTTON }));
        expect(await screen.findByText(KEPT_TEXT)).toBeInTheDocument();
        expect(storage.persist).toHaveBeenCalledTimes(1);
    });

    test("a browser that does not allow it: the button stays, and the page says it was not allowed", async () => {
        setBrowser({ persisted: false, grants: false, userAgent: CHROME });
        renderWithProviders(<KeepDataNotice />);
        fireEvent.click(await screen.findByRole("button", { name: KEEP_BUTTON }));
        expect(await screen.findByText(REFUSED_TEXT)).toBeInTheDocument();
        expect(screen.getByText(helpWords("chromium", { persisted: false, denied: false })[0])).toBeInTheDocument();
    });

    test("right after joining: shown only while the data is not kept, with Not now", async () => {
        setBrowser({ persisted: false });
        const dismiss = jest.fn();
        const first = renderWithProviders(<KeepDataNotice onDismiss={dismiss} />);
        fireEvent.click(await screen.findByRole("button", { name: "Not now" }));
        expect(dismiss).toHaveBeenCalled();
        first.unmount();
        setBrowser({ persisted: true });
        renderWithProviders(<KeepDataNotice onDismiss={dismiss} />);
        await waitFor(() => expect(globalThis.navigator.storage.persisted).toHaveBeenCalled());
        expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
        expect(screen.queryByText(KEPT_TEXT)).toBeNull();
    });

    test("a browser that cannot say: Settings says so", async () => {
        renderWithProviders(<KeepDataNotice />);
        expect(await screen.findByText(UNKNOWN_TEXT)).toBeInTheDocument();
    });
});

describe("a browser with no diary", () => {
    test("says what may have happened, and joins with a pasted link", async () => {
        const join = jest.fn(async () => undefined);
        const joined = jest.fn();
        render(<NoDiaryHere join={join} onJoined={joined} />);
        for (const text of NO_DIARY_WORDS) expect(screen.getByText(text)).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText("Invitation or restore link"), { target: { value: " https://vau.place/a/volodyslav/#k=abc " } });
        fireEvent.click(screen.getByRole("button", { name: "Open the link" }));
        await waitFor(() => expect(joined).toHaveBeenCalled());
        expect(join).toHaveBeenCalledWith("https://vau.place/a/volodyslav/#k=abc");
    });

    test("never says the diary is gone for sure, and warns off a restore link for a copy still in use", () => {
        const words = NO_DIARY_WORDS.join(" ");
        expect(words).not.toMatch(/has deleted/);
        expect(words).toMatch(/may have deleted/);
        expect(words).toMatch(/Home Screen/);
        expect(words).toMatch(/another profile or another browser/);
        expect(words).toMatch(/open a new invitation link here\. Don't make a restore link for that copy/);
    });

    test("a link that does not join says why", async () => {
        const join = jest.fn(async () => { throw new Error("the link has expired"); });
        const joined = jest.fn();
        render(<NoDiaryHere join={join} onJoined={joined} />);
        fireEvent.change(screen.getByLabelText("Invitation or restore link"), { target: { value: "https://vau.place/a/volodyslav/#k=old" } });
        fireEvent.click(screen.getByRole("button", { name: "Open the link" }));
        expect(await screen.findByRole("alert")).toHaveTextContent("the link has expired");
        expect(joined).not.toHaveBeenCalled();
    });
});
