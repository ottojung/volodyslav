import React from "react";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import { DateTime } from "luxon";
import { renderWithProviders } from "./renderWithProviders.jsx";

jest.mock("../src/ConfigPage/storage_api.js", () => ({
    ...jest.requireActual("../src/ConfigPage/storage_api.js"),
    fetchStorage: jest.fn(),
    saveStorageLimit: jest.fn(),
    fetchMemory: jest.fn(),
    saveMemoryCap: jest.fn(),
    mendDamagedRows: jest.fn(),
}));

import { StorageCard } from "../src/ConfigPage/StorageCard.jsx";
import {
    fetchMemory, fetchStorage, mendDamagedRows, parseMemorySetting, parseStorageReport, saveMemoryCap, saveStorageLimit,
} from "../src/ConfigPage/storage_api.js";
import {
    ALL_SENT_TEXT, LOST_TEXT, MEMORY_TEXT, RESET_STEPS, RESET_WARNING, UNSENT_UNKNOWN_TEXT, damagedRowsText, mendResultText,
    needsResetText, overReasonText, sizeText, sizeTextAtStart, unsentLostText,
} from "../src/ConfigPage/storage_words.js";

const MB = 1000 * 1000;

/** A report as the engine worker answers it. */
function workerReport(overrides = {}) {
    return {
        limitBytes: 200 * MB,
        minimumLimitBytes: 40 * MB,
        counted: {
            storedBytes: 150 * MB, databaseBytes: 100 * MB, fileBytes: 50 * MB,
            droppableBytes: 90 * MB, unsentBytes: 0, unsentKnown: true, floorBytes: 25 * MB,
        },
        lastPass: undefined,
        over: [],
        lostItems: 0,
        browser: { usage: 170 * MB, quota: 2000 * MB },
        ...overrides,
    };
}

const MEMORY = { capBytes: 128 * MB, minimumBytes: 16 * MB, caps: { retainedCopies: 4, segmentCache: 64, nodeCacheEntries: 10000 } };

/** @param {object} [overrides] */
function answer(overrides) {
    fetchStorage.mockResolvedValue(parseStorageReport(workerReport(overrides)));
    fetchMemory.mockResolvedValue(parseMemorySetting(MEMORY));
}

describe("Settings' storage section", () => {
    beforeEach(() => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "test" };
        for (const mock of [fetchStorage, saveStorageLimit, fetchMemory, saveMemoryCap, mendDamagedRows]) mock.mockReset();
    });
    afterEach(() => { delete globalThis.VOLODYSLAV_BUILD; });

    it("shows nothing outside the browser build", () => {
        delete globalThis.VOLODYSLAV_BUILD;
        answer();
        renderWithProviders(<StorageCard />);
        expect(screen.queryByText("Storage on this device")).not.toBeInTheDocument();
        expect(fetchStorage).not.toHaveBeenCalled();
    });

    it("shows the limit, what is counted, the floor and what the browser reports", async () => {
        answer({ counted: { storedBytes: 150 * MB, databaseBytes: 100 * MB, fileBytes: 50 * MB, droppableBytes: 90 * MB, unsentBytes: 35 * MB, unsentKnown: true, floorBytes: 25 * MB } });
        renderWithProviders(<StorageCard />);
        expect(await screen.findByLabelText("Storage limit (MB)")).toHaveValue("200");
        expect(screen.getByText(/Volodyslav stores 150 MB: 100 MB of data and 50 MB of photos/)).toBeInTheDocument();
        expect(screen.getByText("Of this, 25 MB must stay on this device whatever the limit.")).toBeInTheDocument();
        expect(screen.getByText("90 MB can be moved to vau.place now.")).toBeInTheDocument();
        expect(screen.getByText("35 MB is not on vau.place yet.")).toBeInTheDocument();
        expect(screen.getByText(/At least 40 MB/)).toBeInTheDocument();
        expect(screen.getByText(/The browser counts 170 MB for this site, of 2000 MB it allows/)).toBeInTheDocument();
        expect(screen.getByText(/has not needed to move anything/)).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("refuses a limit below the smallest accepted without asking the engine, and saves one above it", async () => {
        answer();
        saveStorageLimit.mockResolvedValue(60 * MB);
        renderWithProviders(<StorageCard />);
        const input = await screen.findByLabelText("Storage limit (MB)");
        fireEvent.change(input, { target: { value: "30" } });
        fireEvent.click(screen.getByText("Save limit"));
        expect(await screen.findByText("The limit must be at least 40 MB.")).toBeInTheDocument();
        fireEvent.change(input, { target: { value: "lots" } });
        fireEvent.click(screen.getByText("Save limit"));
        expect(await screen.findByText("Enter a whole number of MB.")).toBeInTheDocument();
        expect(saveStorageLimit).not.toHaveBeenCalled();
        fireEvent.change(input, { target: { value: "60" } });
        fireEvent.click(screen.getByText("Save limit"));
        await waitFor(() => expect(saveStorageLimit).toHaveBeenCalledWith(60 * MB));
        await waitFor(() => expect(fetchStorage).toHaveBeenCalledTimes(2));
    });

    it("shows the engine's refusal of a limit", async () => {
        answer();
        saveStorageLimit.mockRejectedValue(new Error("A storage limit of 45000000 bytes is below what this browser must keep"));
        renderWithProviders(<StorageCard />);
        const input = await screen.findByLabelText("Storage limit (MB)");
        fireEvent.change(input, { target: { value: "45" } });
        fireEvent.click(screen.getByText("Save limit"));
        expect(await screen.findByText(/is below what this browser must keep/)).toBeInTheDocument();
    });

    it.each(["offline", "not-joined", "no-cache-folder", "cache-unreachable", "cache-full", "cache-refused", "nothing-left", "unsent", "floor", "pending"])(
        "says in plain words why it is over the limit: %s", async (reason) => {
            answer({ limitBytes: 100 * MB, over: [reason] });
            renderWithProviders(<StorageCard />);
            const warning = await screen.findByRole("alert", { name: "Over the limit" });
            expect(warning).toHaveTextContent("Volodyslav stores 50 MB more than the limit.");
            expect(warning).toHaveTextContent(overReasonText(reason, 40 * MB));
        });

    it("says what must stay when the floor is past the limit, and the smallest limit to set", async () => {
        answer({ limitBytes: 100 * MB, over: ["floor"] });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Over the limit" });
        expect(warning).toHaveTextContent("the newest part of your history");
        expect(warning).toHaveTextContent("None of it can be moved to vau.place, so the limit is too small for it.");
        expect(warning).toHaveTextContent("Raise the limit to at least 40 MB.");
    });

    it("tells what the last pass did, and why it stopped", async () => {
        answer({
            lastPass: {
                atMillis: DateTime.now().toMillis() - 3 * 60000,
                result: { before: 230 * MB, after: 180 * MB, stopped: "cache-full", dropped: { value: { count: 3, bytes: 20 * MB }, journal: { count: 1, bytes: 1 * MB }, media: { count: 2, bytes: 29 * MB } } },
            },
        });
        renderWithProviders(<StorageCard />);
        expect(await screen.findByText(/last made room 3 minutes ago: it moved 6 items \(50 MB\) to vau.place, and what it stores went from 230 MB to 180 MB\. The space this browser may use on vau.place is full/)).toBeInTheDocument();
    });

    it("shows items lost from the cache folder and what to do", async () => {
        answer({ lostItems: 2 });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Lost items" });
        expect(warning).toHaveTextContent("2 items can't be read back.");
        expect(warning).toHaveTextContent(LOST_TEXT);
        expect(warning).toHaveTextContent(ALL_SENT_TEXT);
        for (const step of RESET_STEPS) expect(warning).toHaveTextContent(step);
        expect(warning).toHaveTextContent(RESET_WARNING);
        expect(warning).toHaveTextContent("another owner device");
        expect(warning).toHaveTextContent("clear this site's data");
    });

    it("shows damaged data in plain words, and mends it on a press", async () => {
        answer({ damagedRows: { count: 1, deletesStopped: true } });
        mendDamagedRows.mockResolvedValue({ mended: 1, left: 0, needsReset: 0 });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Damaged data" });
        expect(warning).toHaveTextContent(damagedRowsText(1, true));
        expect(warning).toHaveTextContent("moves nothing to vau.place and deletes nothing it no longer needs");
        expect(warning).toHaveTextContent("nothing is lost");
        answer();
        fireEvent.click(screen.getByText("Mend"));
        await waitFor(() => expect(mendDamagedRows).toHaveBeenCalledTimes(1));
        expect(await screen.findByText("Mended 1 item.")).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole("alert", { name: "Damaged data" })).not.toBeInTheDocument());
    });

    it("says how to mend damaged data that the Mend button can't write again", async () => {
        answer({ damagedRows: { count: 2, deletesStopped: true } });
        mendDamagedRows.mockResolvedValue({ mended: 0, left: 2, needsReset: 1 });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Damaged data" });
        answer({ damagedRows: { count: 2, deletesStopped: true } });
        fireEvent.click(screen.getByText("Mend"));
        await waitFor(() => expect(warning).toHaveTextContent(needsResetText(1)));
        expect(warning).toHaveTextContent("list of entries");
        for (const step of RESET_STEPS) expect(warning).toHaveTextContent(step);
        expect(warning).toHaveTextContent(RESET_WARNING);
        expect(mendResultText({ mended: 0, left: 2, needsReset: 1 })).toBe(
            "Mended 0 items. 1 item could not be mended now. Try again when this browser is online. " + needsResetText(1)
        );
    });

    it("says what a damaged row that still names its data holds back, and reads a missing count as none", () => {
        expect(damagedRowsText(2, false)).toContain("Until they are mended, the data they point to stays on this device.");
        expect(parseStorageReport(workerReport()).damagedRows).toEqual({ count: 0, deletesStopped: false });
    });

    it("says entries are safe on vau.place only when nothing is unsent", async () => {
        const counted = { storedBytes: 150 * MB, databaseBytes: 100 * MB, fileBytes: 50 * MB, droppableBytes: 90 * MB, unsentBytes: 3 * MB, unsentKnown: true, floorBytes: 25 * MB };
        answer({ lostItems: 1, counted });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Lost items" });
        expect(warning).toHaveTextContent(unsentLostText(3 * MB));
        expect(warning).toHaveTextContent("3.0 MB that this browser saved is not on vau.place yet");
        expect(warning).not.toHaveTextContent(ALL_SENT_TEXT);
        expect(warning).not.toHaveTextContent("safe");
    });

    it("never says entries are safe when what is unsent could not be counted", async () => {
        const counted = { storedBytes: 150 * MB, databaseBytes: 100 * MB, fileBytes: 50 * MB, droppableBytes: 90 * MB, unsentBytes: 0, unsentKnown: false, floorBytes: 25 * MB };
        answer({ lostItems: 1, counted });
        renderWithProviders(<StorageCard />);
        const warning = await screen.findByRole("alert", { name: "Lost items" });
        expect(warning).toHaveTextContent(UNSENT_UNKNOWN_TEXT);
        expect(warning).not.toHaveTextContent(ALL_SENT_TEXT);
        expect(screen.getAllByText(UNSENT_UNKNOWN_TEXT)).toHaveLength(2);
        // An answer without the mark is unknown too.
        expect(parseStorageReport(workerReport({ counted: { ...counted, unsentKnown: undefined } })).counted?.unsentKnown).toBe(false);
    });

    it("shows the memory setting with its text, and saves it", async () => {
        answer();
        saveMemoryCap.mockResolvedValue(parseMemorySetting({ ...MEMORY, capBytes: 24 * MB, caps: { ...MEMORY.caps, retainedCopies: 0 } }));
        renderWithProviders(<StorageCard />);
        const input = await screen.findByLabelText("Memory cap (MB)");
        expect(input).toHaveValue("128");
        expect(screen.getByText(MEMORY_TEXT)).toBeInTheDocument();
        expect(screen.getByText(/keeps a summary of your data in memory between saves/)).toBeInTheDocument();
        fireEvent.change(input, { target: { value: "8" } });
        fireEvent.click(screen.getByText("Save memory cap"));
        expect(await screen.findByText("Enter a whole number of MB, at least 16.")).toBeInTheDocument();
        expect(saveMemoryCap).not.toHaveBeenCalled();
        fireEvent.change(input, { target: { value: "24" } });
        fireEvent.click(screen.getByText("Save memory cap"));
        await waitFor(() => expect(saveMemoryCap).toHaveBeenCalledWith(24 * MB));
        expect(await screen.findByText(/keeps no summary of your data in memory/)).toBeInTheDocument();
    });

    it("refuses an answer that is not a storage report", () => {
        expect(() => parseStorageReport({ counted: null })).toThrow("unexpected storage report");
        expect(parseStorageReport(workerReport({ counted: null })).counted).toBeUndefined();
    });

    it("never says 0 KB of a size that is not zero", () => {
        expect(sizeText(0)).toBe("0 KB");
        expect(sizeText(1)).toBe("under 1 KB");
        expect(sizeText(499)).toBe("under 1 KB");
        expect(sizeText(500)).toBe("1 KB");
        expect(sizeText(850 * 1000)).toBe("850 KB");
        expect(sizeText(4.2 * MB)).toBe("4.2 MB");
        expect(sizeTextAtStart(120)).toBe("Under 1 KB");
        expect(sizeTextAtStart(850 * 1000)).toBe("850 KB");
        expect(unsentLostText(120)).toMatch(/^Under 1 KB that this browser saved is not on vau\.place yet/);
    });
});
