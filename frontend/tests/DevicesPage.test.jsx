import React from "react";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MemoryRouter } from "react-router-dom";
import { renderWithProviders } from "./renderWithProviders.jsx";

jest.mock("../src/DevicesPage/api.js", () => ({
    fetchDevices: jest.fn(),
    addDevice: jest.fn(),
    disconnectDevice: jest.fn(),
    reconnectDevice: jest.fn(),
    addCacheFolder: jest.fn(),
}));

import DevicesPage from "../src/DevicesPage/DevicesPage.jsx";
import { addCacheFolder, addDevice, disconnectDevice, fetchDevices, reconnectDevice } from "../src/DevicesPage/api.js";

const LISTING = {
    owner: true,
    devices: [
        { device: "ownerownerownerx", label: "phone", self: true, cache: "active" },
        { device: "oldlaptopoldlapt", label: "old laptop", self: false, cache: "none" },
        { device: "goneggoneggonegg", label: "gone", self: false, cache: "disconnected for good" },
        { device: "offlineofflineof", label: "offline", self: false, cache: "disconnected" },
        { device: "revokedrevokedre", label: "revoked", self: false, cache: "grants revoked" },
        { device: "busybusybusybusy", label: "busy", self: false, cache: "unknown" },
    ],
};

function renderPage() {
    renderWithProviders(<MemoryRouter><DevicesPage /></MemoryRouter>);
}

describe("the Devices page", () => {
    beforeEach(() => {
        for (const mock of [fetchDevices, addDevice, addCacheFolder, disconnectDevice, reconnectDevice]) mock.mockReset();
        fetchDevices.mockResolvedValue(LISTING);
        globalThis.confirm = jest.fn(() => true);
    });

    it("shows each device's cache folder and offers to add one where there is none", async () => {
        addCacheFolder.mockResolvedValue(undefined);
        renderPage();
        expect(await screen.findByText("no cache folder on vau.place")).toBeInTheDocument();
        expect(screen.getByText("cache folder on vau.place")).toBeInTheDocument();
        expect(screen.getByText("disconnected: no device syncs with it")).toBeInTheDocument();
        expect(screen.getByText("disconnected: its access to vau.place was revoked, so it can't be reconnected")).toBeInTheDocument();
        expect(screen.getByText("it can no longer reach vau.place")).toBeInTheDocument();
        const buttons = screen.getAllByRole("button", { name: "Add cache folder" });
        expect(buttons).toHaveLength(1);
        fireEvent.click(buttons[0]);
        await waitFor(() => expect(addCacheFolder).toHaveBeenCalledWith("oldlaptopoldlapt"));
        expect(await screen.findByText("old laptop takes up its cache folder at its next sync.")).toBeInTheDocument();
    });

    it("reconnects a disconnected device, and says when a device's state is not known", async () => {
        reconnectDevice.mockResolvedValue(undefined);
        renderPage();
        expect(await screen.findByText("cache folder not known right now")).toBeInTheDocument();
        // Reconnect is offered only where the device's access was not revoked.
        const reconnect = screen.getAllByRole("button", { name: "Reconnect" });
        expect(reconnect).toHaveLength(1);
        fireEvent.click(reconnect[0]);
        await waitFor(() => expect(reconnectDevice).toHaveBeenCalledWith("offlineofflineof"));
        // Disconnect is offered for every other device that is not disconnected.
        expect(screen.getAllByRole("button", { name: "Disconnect" })).toHaveLength(3);
    });

    it("makes a computer's link, and a restore link for a device whose data was lost", async () => {
        addDevice.mockResolvedValue({ link: "https://x/#k=1", device: "d", expires: "2999-01-01T00:00:00Z", cacheRefused: null });
        renderPage();
        fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "server" } });
        fireEvent.click(screen.getByLabelText(/a computer running Volodyslav/));
        fireEvent.click(screen.getByRole("button", { name: "Make link" }));
        await waitFor(() => expect(addDevice).toHaveBeenCalledWith({ label: "server", owner: false, browser: false }));
        // The form empties once the link is shown.
        expect(await screen.findByDisplayValue("https://x/#k=1")).toBeInTheDocument();
        // Only a browser's link warns that a computer opening it keeps an unused cache folder.
        expect(screen.queryByText(/Open it in a browser/)).toBeNull();

        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "laptop again" } });
        const restore = screen.getByLabelText("Continues");
        // Removed devices stay listed, so a restore that stopped halfway is made again.
        expect([...restore.querySelectorAll("option")].map((o) => o.value)).toEqual(["", "oldlaptopoldlapt", "goneggoneggonegg", "offlineofflineof", "revokedrevokedre", "busybusybusybusy"]);
        expect(restore.querySelector('option[value="goneggoneggonegg"]')).toHaveTextContent("gone (disconnected), whose data was lost");
        fireEvent.change(restore, { target: { value: "oldlaptopoldlapt" } });
        fireEvent.click(screen.getByRole("button", { name: "Make restore link" }));
        await waitFor(() => expect(addDevice).toHaveBeenLastCalledWith({
            label: "laptop again", owner: false, browser: true, restoreFrom: "oldlaptopoldlapt",
        }));
    });

    it("says what disconnecting does, and warns before a restore link that unsent entries are lost", async () => {
        disconnectDevice.mockResolvedValue(undefined);
        addDevice.mockResolvedValue({ link: "https://x/#k=1", device: "d", expires: "2999-01-01T00:00:00Z", cacheRefused: null });
        renderPage();
        fireEvent.click((await screen.findAllByRole("button", { name: "Disconnect" }))[0]);
        await waitFor(() => expect(disconnectDevice).toHaveBeenCalledWith("oldlaptopoldlapt"));
        expect(globalThis.confirm).toHaveBeenLastCalledWith(expect.stringContaining(
            "No device syncs with it until it is reconnected"));
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "laptop again" } });
        fireEvent.change(screen.getByLabelText("Continues"), { target: { value: "oldlaptopoldlapt" } });
        fireEvent.click(screen.getByRole("button", { name: "Make restore link" }));
        await waitFor(() => expect(addDevice).toHaveBeenCalled());
        expect(globalThis.confirm).toHaveBeenLastCalledWith(expect.stringContaining(
            "Entries saved on oldlaptopoldlapt but not sent yet will never reach vau.place"));
    });

    it("warns when the cache folders no longer fit on vau.place at once", async () => {
        fetchDevices.mockResolvedValue({
            ...LISTING,
            cacheRoom: { neededBytes: 3 * 1024 * 1024 * 1024, limitBytes: 2 * 1024 * 1024 * 1024, neededObjects: 10, limitObjects: 100, browsers: ["phone", "old laptop"] },
        });
        renderPage();
        expect(await screen.findByText(/no longer fit at once: they could need 3072 MB and 10 objects, and this folder holds at most 2048 MB and 100 objects/)).toBeInTheDocument();
        expect(screen.getByText(/Disconnect a browser you no longer use \(phone, old laptop\)/)).toBeInTheDocument();
    });

    it("says when a new browser joins without a cache folder", async () => {
        addDevice.mockResolvedValue({ link: "https://x/#k=1", device: "d", expires: "2999-01-01T00:00:00Z", cacheRefused: "no room" });
        renderPage();
        fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "laptop" } });
        fireEvent.click(screen.getByRole("button", { name: "Make link" }));
        expect(await screen.findByText(/joins without a cache folder on vau.place: no room/)).toBeInTheDocument();
        expect(screen.queryByText(/Open it in a browser/)).toBeNull();
    });

    it("says beside a browser's link that a computer opening it keeps a cache folder it never uses", async () => {
        addDevice.mockResolvedValue({ link: "https://x/#k=1", device: "d", expires: "2999-01-01T00:00:00Z", cacheRefused: null });
        renderPage();
        fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "phone" } });
        fireEvent.click(screen.getByRole("button", { name: "Make link" }));
        expect(await screen.findByText(/Open it in a browser\. A computer running volodyslav join that opens it gets a cache/)).toBeInTheDocument();
    });
});
