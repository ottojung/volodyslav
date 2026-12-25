/**
 * A synchronization closes the open database and opens another one. A request which
 * arrives while one is waiting or running waits for it, and then runs once against
 * the reopened graph.
 */

const fs = require("fs");
const path = require("path");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { transaction } = require("../src/event_log_storage");
const { makeFromBuffer } = require("../src/filesystem/file_ref");
const { asset } = require("../src/event");
const { stubIncrementalDatabaseRemote } = require("./stub_incremental_database_remote");
const { getMockedRootCapabilities } = require("./spies");
const {
    stubLogger,
    stubEnvironment,
    stubDatetime,
    stubAiCalories,
    stubAiTranscriber,
    ensureLiveDatabaseDirectory,
} = require("./stubs");

async function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    stubAiCalories(capabilities, 42);
    stubAiTranscriber(capabilities);
    ensureLiveDatabaseDirectory(capabilities);
    await stubIncrementalDatabaseRemote(capabilities);
    return capabilities;
}

/**
 * @param {string} id
 * @param {string} input
 */
function makeEvent(id, input) {
    return {
        id: eventId.fromString(id),
        date: fromISOString("2024-01-01T00:00:00.000Z"),
        original: input,
        input,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

/** @returns {{ promise: Promise<void>, resolve: () => void }} */
function makeGate() {
    /** @type {() => void} */
    let resolve = () => undefined;
    const promise = new Promise((done) => { resolve = () => done(undefined); });
    return { promise, resolve };
}

function tick() {
    return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Start a transcription pull which stays in flight until the returned gate opens.
 * @param {Awaited<ReturnType<typeof getTestCapabilities>>} capabilities
 */
async function startSlowPull(capabilities) {
    const assetsDir = capabilities.environment.eventLogAssetsDirectory();
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(path.join(assetsDir, "slow.mp3"), "audio");
    const started = makeGate();
    const release = makeGate();
    const transcribe = capabilities.aiTranscription.transcribeStream;
    capabilities.aiTranscription.transcribeStream = async (/** @type {unknown[]} */ ...args) => {
        started.resolve();
        await release.promise;
        return await transcribe(...args);
    };
    const pull = capabilities.interface.pullGraphNode("transcription", ["slow.mp3"]);
    await started.promise;
    return { pull, release };
}

describe("requests arriving while a synchronization waits for a slow pull", () => {
    test("reads and writes run once, after the synchronization", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        const first = makeEvent("first", "text first");
        await iface.mergeEntries([first]);
        const slow = await startSlowPull(capabilities);
        const closedGraph = iface._incrementalGraph;
        const synchronization = iface.synchronizeDatabase();
        await tick();

        const added = makeEvent("second", "text second");
        const attachment = asset.make(added, makeFromBuffer("note.txt", Buffer.from("payload")));
        const requests = [
            transaction(capabilities, async (storage) => { storage.addEntry(added, [attachment]); }),
            iface.setConfig({ help: "new", shortcuts: [] }),
            iface.setOntology({ types: [{ name: "food", description: "eaten" }], modifiers: [] }),
            iface.changeDeletedEntryIds(["first"], []),
            iface.getAllEvents(),
            iface.getConfig(),
            iface.getEventsCount(),
            iface.getValue("all_events"),
            iface.getFreshness("all_events"),
            iface.listMaterializedNodes(),
            iface.isTranscribed(first),
            iface.entryDiaryContent(first),
        ];
        await tick();
        slow.release.resolve();

        await slow.pull;
        await synchronization;
        const outcomes = await Promise.allSettled(requests);
        expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
        expect(iface._incrementalGraph).not.toBe(closedGraph);

        const events = await iface.getAllEvents();
        expect(events.map((event) => event.id.identifier).sort()).toEqual(["first", "second"]);
        await expect(iface.getDeletedEntryIds()).resolves.toEqual(["first"]);
        await expect(iface.getConfig()).resolves.toEqual({ help: "new", shortcuts: [] });
        await expect(iface.getOntology()).resolves.toMatchObject({ types: [{ name: "food" }] });
        expect(fs.readFileSync(asset.targetPath(capabilities, attachment), "utf8")).toBe("payload");
    });

    test("a value set between two synchronizations is not dropped", async () => {
        const capabilities = await getTestCapabilities();
        const iface = capabilities.interface;
        await iface.setConfig({ help: "old", shortcuts: [] });
        await Promise.all([
            iface.synchronizeDatabase(),
            iface.setConfig({ help: "new", shortcuts: [] }),
            iface.synchronizeDatabase(),
        ]);
        await expect(iface.getConfig()).resolves.toEqual({ help: "new", shortcuts: [] });
    });
});

test("a calorie estimate finishes when another request is already waiting for the graph", async () => {
    const capabilities = await getTestCapabilities();
    const iface = capabilities.interface;
    const ontology = { types: [{ name: "food", description: "eaten" }], modifiers: [] };
    await iface.setOntology(ontology);
    await iface.mergeEntries([makeEvent("1", "food bread")]);

    // The estimate's own pull holds the graph when the other requests start waiting,
    // and it reads the ontology only after they do.
    const graph = iface._incrementalGraph;
    const reads = graph.storage.withUserOperation.bind(graph.storage);
    const inFlight = makeGate();
    const release = makeGate();
    graph.storage.withUserOperation = async (/** @type {any} */ fn) => {
        inFlight.resolve();
        await release.promise;
        return await reads(fn);
    };
    const estimate = graph.pull("calories", ["1"]);
    await inFlight.promise;
    const waiting = [iface.invalidateGraphNode("config"), iface.synchronizeDatabase()];
    await tick();
    release.resolve();

    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve("still waiting"), 3000); });
    await expect(Promise.race([estimate, deadline])).resolves.toEqual({ type: "calories", value: 42 });
    clearTimeout(timer);
    await Promise.all(waiting);
    expect(capabilities.aiCalories.estimateCalories.mock.calls[0][2]).toEqual(ontology);
});
