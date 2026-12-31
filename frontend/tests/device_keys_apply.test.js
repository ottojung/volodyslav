/**
 * Keys saved in Manage Config reach the engine running in this tab at once
 * (`src/engine/bridge.js`, `applyDeviceKeys`), so the next AI call uses them.
 */

import { applyDeviceKeys, installEngine } from "../src/engine/bridge.js";

describe("handing the device's AI keys to the engine", () => {
    beforeEach(() => { globalThis.localStorage.clear(); });

    test("answers false while no engine runs in this tab", async () => {
        expect(await applyDeviceKeys()).toBe(false);
    });

    test("sends every key saved on this device, an unsaved one as empty, and answers whether the engine took them", async () => {
        globalThis.fetch = jest.fn();
        /** @type {Array<Record<string, unknown>>} */
        const sent = [];
        let refuse = false;
        installEngine(async (message) => {
            sent.push(message);
            if (refuse) throw new Error("the engine is not open");
            return { id: 1, ok: true };
        });
        globalThis.localStorage.setItem("volodyslav-openai-key", "sk-synthetic");

        expect(await applyDeviceKeys()).toBe(true);
        expect(sent).toEqual([{
            type: "device-keys",
            keys: { VOLODYSLAV_OPENAI_API_KEY: "sk-synthetic", VOLODYSLAV_GEMINI_API_KEY: "" },
        }]);

        refuse = true;
        expect(await applyDeviceKeys()).toBe(false);
    });
});
