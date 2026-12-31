/**
 * A config save that fails for a reason other than a full storage
 * (`writeBoxedNode` in `generators/interface/graph_api.js`), on Node, where no write is
 * refused for want of space: the value stays in the config's box, so the next read
 * computes the config from it and keeps it.
 */

const { getMockedRootCapabilities } = require("./spies");
const { stubLogger, stubEnvironment, stubDatetime, ensureLiveDatabaseDirectory } = require("./stubs");

/** A failure of the save's pull that is not a full storage's refusal. */
class SimulatedPullFailure extends Error {
    constructor() {
        super("simulated pull failure");
        this.name = "SimulatedPullFailure";
    }
}

function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    ensureLiveDatabaseDirectory(capabilities);
    return capabilities;
}

describe("a config save that fails on Node", () => {
    test("leaves its value in the box, so the next read computes the config from it", async () => {
        const capabilities = getTestCapabilities();
        const iface = capabilities.interface;
        const graph = await iface.ensureInitialized();
        await iface.setConfig({ help: "saved", shortcuts: [] });
        const failure = new SimulatedPullFailure();
        const pull = jest.spyOn(graph, "pullUserValue").mockRejectedValueOnce(failure);
        const unsaved = { help: "unsaved", shortcuts: [] };
        await expect(iface.setConfig(unsaved)).rejects.toBe(failure);
        pull.mockRestore();
        expect(iface._configBox).toEqual({ value: unsaved });
        expect(await iface.getFreshness("config")).toBe("potentially-outdated");
        expect(await iface.getConfig()).toEqual(unsaved);
        expect(await iface.getFreshness("config")).toBe("up-to-date");
    });
});
