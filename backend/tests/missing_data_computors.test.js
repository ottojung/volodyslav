/**
 * Computors let `MissingDataError` through, and the ones with side effects read what
 * they need before their side effect (`docs/specs/skrynia-local-storage-limit.md`,
 * "Fetching without holding the graph lock", steps 4 and 5). A computor that swallowed
 * the error would commit a wrong value, and the Journal would publish it.
 */

const { createDefaultGraphDefinition } = require("../src/generators/interface/default_graph");
const { isMissingDataError, makeMissingDataError } = require("../src/generators/incremental_graph/database");
const { compileValidatedGraphSchema } = require("../src/generators/incremental_graph/graph_schema");
const { getMockedRootCapabilities } = require("./spies");
const { stubEnvironment, stubLogger, stubDatetime } = require("./stubs");

function missing() {
    return makeMissingDataError("node", "0".repeat(64), "value");
}

function capabilitiesOf(kind = "node") {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: kind };
    return capabilities;
}

function nodeOf(capabilities, output) {
    const node = createDefaultGraphDefinition(capabilities).find((candidate) => candidate.output === output);
    if (node === undefined) throw new Error("no node " + output);
    return node;
}

const SERIALIZED_EVENT = {
    id: "e1",
    date: "2024-01-01T00:00:00.000Z",
    original: "food apple",
    input: "food apple",
    modifiers: {},
    type: "food",
    description: "apple",
    creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "h" },
};

/** The nodes with side effects that the tests below run against a read of dropped data. */
const CHECKED_SIDE_EFFECT_NODES = ["calories(e)", "event_audios_list(e)", "transcription(a)"];

describe("computors and dropped data", () => {
    test("every node with side effects of the default graph is checked here", () => {
        const outputs = createDefaultGraphDefinition(capabilitiesOf())
            .filter((node) => node.hasSideEffects)
            .map((node) => node.output)
            .sort();
        expect(outputs).toEqual(CHECKED_SIDE_EFFECT_NODES);
    });

    test("calories(e) lets MissingDataError through and makes no AI call", async () => {
        const capabilities = capabilitiesOf();
        capabilities.interface = { getOntologyDuringPull: jest.fn().mockRejectedValue(missing()) };
        capabilities.aiCalories = { estimateCalories: jest.fn().mockResolvedValue(10) };
        const node = nodeOf(capabilities, "calories(e)");
        const input = { type: "basic_context", eventId: "e1", events: [SERIALIZED_EVENT] };
        const error = await node.computor([input], undefined, ["e1"]).catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
        expect(capabilities.aiCalories.estimateCalories).not.toHaveBeenCalled();
        expect(node.hiddenReads).toEqual(["ontology"]);
    });

    test("transcription(a) lets MissingDataError through and makes no AI call", async () => {
        const capabilities = capabilitiesOf("browser");
        capabilities.checker.instantiate = jest.fn().mockRejectedValue(missing());
        capabilities.aiTranscription.transcribeStream = jest.fn();
        const node = nodeOf(capabilities, "transcription(a)");
        const error = await node.computor([], undefined, ["2024-01/01/e1/a.mp3"]).catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
        expect(capabilities.aiTranscription.transcribeStream).not.toHaveBeenCalled();
    });

    test("event_audios_list(e) lets MissingDataError through instead of listing nothing", async () => {
        const capabilities = capabilitiesOf();
        capabilities.checker.directoryExists = jest.fn().mockResolvedValue({ path: "/dir" });
        capabilities.scanner.scanDirectory = jest.fn().mockRejectedValue(missing());
        const node = nodeOf(capabilities, "event_audios_list(e)");
        const error = await node.computor([{ type: "event", value: SERIALIZED_EVENT }], undefined, ["e1"]).catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
    });

    test("transcription confirms a browser has the audio's contents before it calls the AI", async () => {
        const capabilities = capabilitiesOf("browser");
        capabilities.checker.instantiate = jest.fn().mockResolvedValue({ path: "/assets/a.mp3" });
        capabilities.reader.readFileAsBuffer = jest.fn().mockRejectedValue(missing());
        capabilities.reader.createReadStream = jest.fn();
        capabilities.aiTranscription.transcribeStream = jest.fn();
        const node = nodeOf(capabilities, "transcription(a)");
        const error = await node.computor([], undefined, ["2024-01/01/e1/a.mp3"]).catch((e) => e);
        expect(isMissingDataError(error)).toBe(true);
        expect(capabilities.reader.createReadStream).not.toHaveBeenCalled();
        expect(capabilities.aiTranscription.transcribeStream).not.toHaveBeenCalled();
    });

    test("a Node installation does not read the audio twice", async () => {
        const capabilities = capabilitiesOf("node");
        const stop = new Error("stop at the AI call");
        capabilities.checker.instantiate = jest.fn().mockResolvedValue({ path: "/assets/a.mp3" });
        capabilities.reader.readFileAsBuffer = jest.fn();
        capabilities.reader.createReadStream = jest.fn().mockReturnValue({});
        capabilities.aiTranscription.transcribeStream = jest.fn().mockRejectedValue(stop);
        const node = nodeOf(capabilities, "transcription(a)");
        await expect(node.computor([], undefined, ["2024-01/01/e1/a.mp3"])).rejects.toBe(stop);
        expect(capabilities.reader.readFileAsBuffer).not.toHaveBeenCalled();
    });

    test("a file that is not there is still this node's own failure, and a failed scan an empty list", async () => {
        const capabilities = capabilitiesOf();
        capabilities.checker.instantiate = jest.fn().mockRejectedValue(new Error("ENOENT"));
        const transcription = nodeOf(capabilities, "transcription(a)");
        const error = await transcription.computor([], undefined, ["2024-01/01/e1/a.mp3"]).catch((e) => e);
        expect(error.name).toBe("TranscriptionAssetNotFoundError");

        capabilities.checker.directoryExists = jest.fn().mockResolvedValue({ path: "/dir" });
        capabilities.scanner.scanDirectory = jest.fn().mockRejectedValue(new Error("EACCES"));
        const list = await nodeOf(capabilities, "event_audios_list(e)")
            .computor([{ type: "event", value: SERIALIZED_EVENT }], undefined, ["e1"]);
        expect(list.audioPaths).toEqual([]);
    });
});

describe("node definitions declare hidden reads and how they use the old value", () => {
    const base = { inputs: [], computor: async () => ({ type: "entry_description", description: "" }), isDeterministic: true, hasSideEffects: false };

    test("a hidden read must name a node of the schema that takes no arguments", () => {
        expect(() => compileValidatedGraphSchema([
            { ...base, output: "x" },
            { ...base, output: "y", hiddenReads: ["x"] },
        ])).not.toThrow();
        expect(() => compileValidatedGraphSchema([
            { ...base, output: "x(a)" },
            { ...base, output: "y", hiddenReads: ["x"] },
        ])).toThrow(/Hidden read 'x'/);
        expect(() => compileValidatedGraphSchema([{ ...base, output: "y", hiddenReads: ["nothing"] }])).toThrow(/Hidden read/);
        expect(() => compileValidatedGraphSchema([{ ...base, output: "y", hiddenReads: "x" }])).toThrow(/hiddenReads/);
    });

    test("oldValueUse is 'compared', 'ignored' or absent", () => {
        expect(() => compileValidatedGraphSchema([{ ...base, output: "y", oldValueUse: "compared" }])).not.toThrow();
        expect(() => compileValidatedGraphSchema([{ ...base, output: "y", oldValueUse: "ignored" }])).not.toThrow();
        expect(() => compileValidatedGraphSchema([{ ...base, output: "y", oldValueUse: "used" }])).toThrow(/oldValueUse/);
    });
});
