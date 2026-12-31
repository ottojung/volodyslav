import React from "react";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { renderWithProviders } from "./renderWithProviders.jsx";
import { UpdateCard, updateWords } from "../src/ConfigPage/UpdateCard.jsx";
import { linkStarter } from "../src/engine/starter_link.js";

/**
 * Settings shows plainly that an update waits and why it hasn't started, and its
 * button tries it again (`docs/specs/skrynia-browser-runtime.md`, "An update is one
 * switch").
 */
describe("UpdateCard", () => {
    afterEach(() => linkStarter(undefined));

    test("shows nothing while no update waits", () => {
        linkStarter({ update: () => null, retryUpdate: jest.fn() });
        renderWithProviders(<UpdateCard />);
        expect(screen.queryByText("Try the update again")).not.toBeInTheDocument();
    });

    test("says plainly that a newer release can't be taken here, and what to do", () => {
        linkStarter({ update: () => null, refused: () => ({ version: "v0.3.1", live: "v0.3.1-rc2" }), retryUpdate: jest.fn() });
        renderWithProviders(<UpdateCard />);
        expect(screen.getByText("A newer release can't be taken here")).toBeInTheDocument();
        expect(screen.getByText(/Volodyslav v0.3.1 is out, but this browser can't take it as an update by itself/)).toBeInTheDocument();
        expect(screen.getByText(/doesn't sync with devices that run v0.3.1/)).toBeInTheDocument();
        expect(screen.getByText(/make an invitation link for this browser/)).toBeInTheDocument();
        // Entries saved here after the other devices updated never reach them by sync,
        // so the newest is looked for there before anything is cleared.
        expect(screen.getByText(/entries saved here since your other devices moved to v0.3.1 don't reach them/)).toBeInTheDocument();
        expect(screen.getByText(/look for the newest entry you saved in this browser\. If it is not there, don't clear anything/)).toBeInTheDocument();
        expect(screen.queryByText(/see that it worked/)).not.toBeInTheDocument();
        expect(screen.queryByText("Try the update again")).not.toBeInTheDocument();
    });

    test("says that an update waits for vau.place, and its button tries it again", async () => {
        const retryUpdate = jest.fn(async () => undefined);
        linkStarter({ update: () => ({ version: "v2", failure: { reason: "needs-vau-place", detail: "offline", atMillis: 0 } }), retryUpdate });
        renderWithProviders(<UpdateCard />);
        expect(screen.getByText(/Volodyslav v2 is downloaded and waits/)).toBeInTheDocument();
        expect(screen.getByText(/needs vau.place once/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole("button", { name: "Try the update again" }));
        await waitFor(() => expect(retryUpdate).toHaveBeenCalled());
    });

    test("words for each reason", () => {
        expect(updateWords({ version: "v2", failure: undefined })[1]).toBe("It starts the next time Volodyslav opens.");
        const failure = { detail: "", atMillis: 0 };
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "error", detail: "out of memory" } })[1])
            .toMatch(/The update failed when it was last tried \(.*\): out of memory\. It is tried again once a day, or now with the button\./);
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "incompatible" } })[1])
            .toMatch(/It could not update this browser's data when it was last tried/);
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "needs-vau-place" } })[1]).toMatch(/It is tried again each time Volodyslav opens\./);
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "skipped" } })[1]).toMatch(/^It was skipped for now when it was last tried \(.*\)\. It is tried again once a day, or now with the button\.$/);
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "interrupted" } })[1]).toMatch(/stopped before it finished.* once a day, or now with the button\./);
        expect(updateWords({ version: "v2", failure: { ...failure, reason: "storage-full" } })[1])
            .toMatch(/^This browser's storage was full during its last try \(.*\), so it could not update this browser's data; nothing was changed\. Free some space on this device\. It is tried again once a day, or now with the button\.$/);
    });
});
