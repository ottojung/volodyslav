import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ScreenGuard } from "../src/ScreenGuard.jsx";
import { linkStarter } from "../src/engine/starter_link.js";

/**
 * A screen of a browser build that throws as it renders shows the error in plain
 * words and a button that starts the app again, never a blank page
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch").
 */
describe("ScreenGuard", () => {
    afterEach(() => linkStarter(undefined));

    function Broken() {
        throw new Error("the screen broke");
    }

    test("shows the screens while they render", () => {
        render(<ScreenGuard><p>the screens</p></ScreenGuard>);
        expect(screen.getByText("the screens")).toBeInTheDocument();
    });

    test("says what went wrong, and Try again starts the app again through the starter", async () => {
        const retryUpdate = jest.fn(async () => undefined);
        linkStarter({ update: () => null, retryUpdate });
        jest.spyOn(console, "error").mockImplementation(() => undefined);
        render(<ScreenGuard><Broken /></ScreenGuard>);
        expect(screen.getByRole("alert")).toHaveTextContent("Volodyslav hit an error showing this screen (the screen broke).");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(retryUpdate).toHaveBeenCalled());
        jest.restoreAllMocks();
    });
});
