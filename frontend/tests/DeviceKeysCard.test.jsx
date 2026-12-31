import React from "react";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { renderWithProviders } from "./renderWithProviders.jsx";

jest.mock("../src/engine/bridge.js", () => ({
    applyDeviceKeys: jest.fn(),
}));

import { DeviceKeysCard } from "../src/ConfigPage/DeviceKeysCard.jsx";
import { applyDeviceKeys } from "../src/engine/bridge.js";

describe("Manage Config's AI keys on this device", () => {
    beforeEach(() => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "test" };
        globalThis.localStorage.clear();
        applyDeviceKeys.mockReset();
    });
    afterEach(() => { delete globalThis.VOLODYSLAV_BUILD; });

    it("shows nothing outside the browser build", () => {
        delete globalThis.VOLODYSLAV_BUILD;
        renderWithProviders(<DeviceKeysCard />);
        expect(screen.queryByText("AI keys on this device")).not.toBeInTheDocument();
    });

    it("saves a key on this device and hands it to the running engine at once", async () => {
        applyDeviceKeys.mockResolvedValue(true);
        renderWithProviders(<DeviceKeysCard />);
        fireEvent.change(screen.getByLabelText("Gemini API key"), { target: { value: "synthetic-gemini" } });
        fireEvent.click(screen.getByText("Save keys"));
        expect(await screen.findByText("They are used from now on.")).toBeInTheDocument();
        expect(globalThis.localStorage.getItem("volodyslav-gemini-key")).toBe("synthetic-gemini");
        expect(applyDeviceKeys).toHaveBeenCalledTimes(1);
        expect(screen.queryByText("Reload the page to use them.")).not.toBeInTheDocument();
    });

    it("says a reload is needed when no engine took the keys", async () => {
        applyDeviceKeys.mockResolvedValue(false);
        renderWithProviders(<DeviceKeysCard />);
        fireEvent.change(screen.getByLabelText("OpenAI API key"), { target: { value: "sk-synthetic" } });
        fireEvent.click(screen.getByText("Save keys"));
        expect(await screen.findByText("Reload the page to use them.")).toBeInTheDocument();
        await waitFor(() => expect(globalThis.localStorage.getItem("volodyslav-openai-key")).toBe("sk-synthetic"));
    });
});
