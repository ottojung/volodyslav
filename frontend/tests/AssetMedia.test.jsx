import React from "react";
import { screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import { renderWithProviders } from "./renderWithProviders.jsx";
import { AssetAudio, AssetImage, NEEDS_VAU_PLACE_TEXT, needsVauPlace, probeAsset } from "../src/EntryDetail/AssetMedia.jsx";
import { FIRST_RETRY_MS } from "../src/online_retry.js";

/** @param {number} status @param {unknown} body */
function answer(status, body) {
    return { status, json: async () => body };
}

describe("a photo or recording kept on vau.place only", () => {
    const originalFetch = global.fetch;
    afterEach(() => {
        global.fetch = originalFetch;
    });

    it("tells a 503 with needsVauPlace from other failures", async () => {
        global.fetch = jest.fn()
            .mockResolvedValueOnce(answer(503, { needsVauPlace: true }))
            .mockResolvedValueOnce(answer(503, { error: "busy" }))
            .mockResolvedValueOnce(answer(404, { needsVauPlace: true }))
            .mockRejectedValueOnce(new Error("no engine"));
        expect(await needsVauPlace("/api/assets/a.jpg")).toBe(true);
        expect(await needsVauPlace("/api/assets/a.jpg")).toBe(false);
        expect(await needsVauPlace("/api/assets/a.jpg")).toBe(false);
        expect(await needsVauPlace("/api/assets/a.jpg")).toBe(false);
    });

    it("shows a placeholder in place of the photo offline, and the photo again once online", async () => {
        global.fetch = jest.fn().mockResolvedValue(answer(503, { needsVauPlace: true }));
        renderWithProviders(<AssetImage url="/api/assets/2027-01/05/e1/photo.jpg" alt="photo.jpg" />);
        fireEvent.error(screen.getByAltText("photo.jpg"));
        expect(await screen.findByText(NEEDS_VAU_PLACE_TEXT)).toBeInTheDocument();
        expect(screen.queryByAltText("photo.jpg")).not.toBeInTheDocument();
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(screen.getByAltText("photo.jpg")).toHaveAttribute("src", "/api/assets/2027-01/05/e1/photo.jpg");
    });

    it("keeps the photo element when it failed for another reason", async () => {
        global.fetch = jest.fn().mockResolvedValue(answer(404, { error: "not found" }));
        renderWithProviders(<AssetImage url="/api/assets/x.jpg" alt="x.jpg" />);
        fireEvent.error(screen.getByAltText("x.jpg"));
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/assets/x.jpg", expect.anything()));
        expect(screen.getByAltText("x.jpg")).toBeInTheDocument();
        expect(screen.queryByText(NEEDS_VAU_PLACE_TEXT)).not.toBeInTheDocument();
    });

    it("loads the photo again, once, when its URL answers after the element failed", async () => {
        global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
        renderWithProviders(<AssetImage url="/api/assets/y.jpg" alt="y.jpg" />);
        const first = screen.getByAltText("y.jpg");
        fireEvent.error(first);
        await waitFor(() => expect(screen.getByAltText("y.jpg")).not.toBe(first));
        const second = screen.getByAltText("y.jpg");
        fireEvent.error(second);
        await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
        expect(screen.getByAltText("y.jpg")).toBe(second);
        expect(await probeAsset("/api/assets/y.jpg")).toBe("ok");
    });

    it("asks again on a timer while vau.place does not answer, though the browser is online", async () => {
        jest.useFakeTimers();
        global.fetch = jest.fn().mockResolvedValue(answer(503, { needsVauPlace: true }));
        const { unmount } = renderWithProviders(<AssetImage url="/api/assets/z.jpg" alt="z.jpg" />);
        try {
            fireEvent.error(screen.getByAltText("z.jpg"));
            expect(await screen.findByText(NEEDS_VAU_PLACE_TEXT)).toBeInTheDocument();
            act(() => { jest.advanceTimersByTime(FIRST_RETRY_MS); });
            expect(screen.getByAltText("z.jpg")).toHaveAttribute("src", "/api/assets/z.jpg");
        } finally {
            unmount();
            jest.useRealTimers();
        }
    });

    it("shows a placeholder in place of the recording offline", async () => {
        global.fetch = jest.fn().mockResolvedValue(answer(503, { needsVauPlace: true }));
        const { container } = renderWithProviders(<AssetAudio url="/api/assets/2027-01/05/e1/diary-audio.webm" />);
        const audio = container.querySelector("audio");
        expect(audio).not.toBeNull();
        fireEvent.error(audio);
        expect(await screen.findByText(NEEDS_VAU_PLACE_TEXT)).toBeInTheDocument();
        expect(container.querySelector("audio")).toBeNull();
    });
});
