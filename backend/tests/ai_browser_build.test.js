/**
 * Tests for ai/browser_build: the OpenAI client a Node installation and the browser
 * build make.
 */

jest.mock("openai", () => ({
    OpenAI: jest.fn(),
}));

const { OpenAI } = require("openai");
const { isBrowserBuild, makeOpenAIClient } = require("../src/ai/browser_build");
const calories = require("../src/ai/calories");

describe("ai/browser_build", () => {
    afterEach(() => {
        delete globalThis.VOLODYSLAV_BUILD;
        jest.clearAllMocks();
    });

    it("is not the browser build without the build's constant", () => {
        expect(isBrowserBuild()).toBe(false);
    });

    it("is not the browser build when the constant says the build is not browser-only", () => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: false, version: "" };
        expect(isBrowserBuild()).toBe(false);
    });

    it("is the browser build when the constant says so", () => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "v0.1.0-1-gabcdef1" };
        expect(isBrowserBuild()).toBe(true);
    });

    it("makes a Node installation's OpenAI client from the key alone", () => {
        makeOpenAIClient("node-key");
        expect(OpenAI).toHaveBeenCalledTimes(1);
        expect(OpenAI).toHaveBeenCalledWith({ apiKey: "node-key" });
    });

    it("tells the OpenAI library that the browser build runs it in a browser", () => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "v0.1.0-1-gabcdef1" };
        makeOpenAIClient("device-key");
        expect(OpenAI).toHaveBeenCalledTimes(1);
        expect(OpenAI).toHaveBeenCalledWith({ apiKey: "device-key", dangerouslyAllowBrowser: true });
    });

    it("is the client the AI capabilities use", async () => {
        globalThis.VOLODYSLAV_BUILD = { browserOnly: true, version: "v0.1.0-1-gabcdef1" };
        const create = jest.fn().mockResolvedValue({ choices: [{ message: { content: "95" } }] });
        OpenAI.mockImplementation(() => ({ chat: { completions: { create } } }));
        const capabilities = { environment: { openaiAPIKey: () => "device-key" } };
        const ai = calories.make(() => capabilities);
        const event = { id: "e1", input: "food apple", type: "food", description: "apple", original: "food apple", modifiers: {} };
        const result = await ai.estimateCalories(event, [event], { types: [], modifiers: [] });
        expect(result).toBe(95);
        expect(OpenAI).toHaveBeenCalledWith({ apiKey: "device-key", dangerouslyAllowBrowser: true });
    });
});
