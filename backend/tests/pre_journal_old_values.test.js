/**
 * The upgrade of a pre-Journal database which holds values older than the release
 * that wrote it.
 *
 * Every release keeps the values it finds, so a database of the last pre-Journal
 * release can hold what the releases of March 2026 stored: entries whose creator has no
 * `hostname`, cached `event(e)` values holding a live event (`id: {identifier}`,
 * `date: {_luxonDateTime}`) with `type`, `description` and `modifiers`. The upgrade
 * keeps the user's data and the AI results as they are, leaves out what the graph can
 * compute again, and refuses only a value which is the user's and cannot be read.
 */
const { getRootDatabase } = require("../src/generators/incremental_graph");
const { nodeIdentifierFromString, stringToNodeKeyString } = require("../src/generators/incremental_graph/database");
const { getEntries } = require("../src/entry");
const { runDiarySummaryPipeline } = require("../src/jobs/diary_summary");
const { RETIRED_LIST_HEADS } = require("./retired_list_nodes");
const { SHARED, addEntry, makeRemote, preJournalDevice, start, stop, sync, shownOn } = require("./pre_journal_upgrade_helpers");

jest.setTimeout(120000);

const ENTRY = "h9p9dcjt88klopkg"; // "text shared 0" of the snapshots, without computed values but these two:
const AUDIO = `2026-12/24/${ENTRY}/memo.mp3`;
const OLD_CREATOR = { name: "Volodyslav", uuid: "81c3188c-d2cc-4879-a237-cdd0f1121346", version: "v0.1.0-4301-gcadb9cfa" };
const TIMES = { createdAt: "2026-03-09T10:00:00.000-07:00", modifiedAt: "2026-03-09T10:00:00.000-07:00" };
const TRANSCRIPTION = { text: "words of March", transcriber: { name: "gemini", creator: "Google" }, creator: OLD_CREATOR };

const keyOf = (/** @type {string} */ head, /** @type {Array<string>} */ ...args) => JSON.stringify({ head, args });

/** An entry as the releases of March 2026 kept it inside a computed value. */
const LIVE_EVENT = {
    id: { identifier: ENTRY },
    date: { _luxonDateTime: "2026-12-24T11:15:10.000-07:00" },
    original: "text shared 0", input: "text shared 0",
    type: "text", description: "shared 0", modifiers: {},
    creator: OLD_CREATOR,
};

/**
 * Change the stopped device's database: `change` gives a node's new value from the one
 * it has, or undefined when it has none, and the node is added when it was missing.
 * @param {*} device
 * @param {Array<{key: string, change: (value: *) => *, inputs?: Array<string>}>} nodes
 */
async function changeValues(device, nodes) {
    const database = await getRootDatabase(device);
    const storage = database.getSchemaStorage();
    const pairs = [...(await storage.global.get("identifiers_keys_map"))];
    const idOf = (/** @type {string} */ key) => pairs.find(([, text]) => String(text) === key)?.[0];
    let index = 900;
    for (const { key, change, inputs = [] } of nodes) {
        let id = idOf(key);
        if (id === undefined) {
            index += 1;
            id = nodeIdentifierFromString(`${index.toString(36)}-scpugknuuayjfcbv`);
            pairs.push([id, stringToNodeKeyString(key)]);
            await storage.freshness.put(id, "up-to-date");
            await storage.timestamps.put(id, TIMES);
            for (const input of inputs) {
                const inputId = idOf(input);
                const dependents = (await storage.valid.get(inputId)) ?? [];
                await storage.valid.put(inputId, [...dependents, id]);
            }
        }
        await storage.values.put(id, change(await storage.values.get(id)));
    }
    await storage.global.put("identifiers_keys_map", pairs);
    await storage.global.put("last_node_index", index);
    await database.close();
}

/** @param {*} value */
const node = (value) => () => value;

/** @param {*} device */
async function headsOf(device) {
    return (await device.interface.listMaterializedNodes()).map(([head]) => head);
}

/**
 * @param {*} device
 * @param {string} remote
 */
async function expectNothingPublished(device, remote) {
    const { stdout } = await device.git.call("ls-remote", "--heads", remote);
    expect(stdout).not.toContain("journal-canonical-bootstrap");
}

describe("upgrading a database which holds values of older releases", () => {
    test("keeps old entries and AI results as they are, and computes the rest again", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const laptop = await preJournalDevice("laptop", remote);
        const oldEntry = {
            id: "marchmarchmarchm", date: "2026-03-09T10:00:00-0700", original: "food soup", input: "food soup",
            type: "food", description: "soup", modifiers: {}, creator: OLD_CREATOR,
        };
        await changeValues(phone, [
            { key: keyOf("all_events"), change: (value) => ({ ...value, events: [...value.events, oldEntry] }) },
            { key: keyOf("basic_context", oldEntry.id), inputs: [keyOf("all_events")],
                change: node({ type: "basic_context", eventId: oldEntry.id, events: [oldEntry] }) },
            { key: keyOf("calories", oldEntry.id), inputs: [keyOf("basic_context", oldEntry.id)],
                change: node({ type: "calories", value: 321 }) },
            { key: keyOf("event", ENTRY), change: node({ type: "event", value: LIVE_EVENT }) },
            { key: keyOf("entry_description", ENTRY), inputs: [keyOf("event", ENTRY)],
                change: node({ type: "entry_description" }) },
            { key: keyOf("transcription", AUDIO), change: node({ type: "transcription", value: TRANSCRIPTION }) },
            { key: keyOf("event_transcription", ENTRY, AUDIO), inputs: [keyOf("event", ENTRY), keyOf("transcription", AUDIO)],
                change: node({ type: "event_transcription", event: LIVE_EVENT, transcription: TRANSCRIPTION }) },
        ]);
        const estimateCalories = jest.fn().mockResolvedValue(1);
        const transcribeStream = jest.fn();
        for (const device of [phone, laptop]) {
            device.aiCalories.estimateCalories = estimateCalories;
            device.aiTranscription.transcribeStream = transcribeStream;
        }

        await start(phone);
        const { events } = await phone.interface.pullGraphNode("all_events");
        expect(events[0]).toEqual(oldEntry);
        expect(await shownOn(phone)).toEqual(["food soup", "text only on the phone", ...SHARED].sort());
        const heads = await headsOf(phone);
        expect(heads.filter((head) => RETIRED_LIST_HEADS.includes(head))).toEqual([]);
        expect(phone.logger.logWarning).toHaveBeenCalledWith(
            { leftOut: expect.arrayContaining([keyOf("event", ENTRY), keyOf("entry_description", ENTRY), keyOf("event_transcription", ENTRY, AUDIO)]) },
            expect.stringContaining("leaves out 3 computed values")
        );

        // Both devices end with the same, and nothing asks an AI again.
        await expect(sync(phone)).rejects.toThrow(/laptop/);
        await start(laptop);
        await addEntry(laptop, "text added later");
        await sync(laptop);
        await sync(phone);
        for (const device of [phone, laptop]) {
            expect(await shownOn(device)).toContain("food soup");
            expect(await shownOn(device)).toContain("text added later");
            const read = await device.interface.getEvent(ENTRY);
            expect(read.id.identifier).toBe(ENTRY);
            expect(read.input).toBe("text shared 0");
            const transcribed = await device.interface.getEventTranscriptionForAudioPath(ENTRY, AUDIO);
            expect(transcribed.transcription).toEqual(TRANSCRIPTION);
            await expect(device.interface.getCaloriesForEventId(oldEntry.id)).resolves.toMatchObject({ value: 321 });
        }
        expect(estimateCalories).not.toHaveBeenCalled();
        expect(transcribeStream).not.toHaveBeenCalled();
        await stop(phone);
        await stop(laptop);
    });

    test("leaves out a computed value nobody can read, with what was computed from it", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await changeValues(phone, [
            { key: keyOf("basic_context", ENTRY), change: node({ type: "basic_context", eventId: ENTRY, events: "none" }) },
            { key: keyOf("calories", ENTRY), inputs: [keyOf("basic_context", ENTRY)], change: node({ type: "calories", value: 5 }) },
            { key: keyOf("transcription", AUDIO), change: node({ type: "transcription", value: 7 }) },
            { key: keyOf("events_count"), inputs: [keyOf("all_events")], change: node({ type: "events_count", count: null }) },
        ]);
        phone.aiCalories.estimateCalories = jest.fn().mockResolvedValue(6);

        await start(phone);
        const nodes = (await phone.interface.listMaterializedNodes()).map(([head, args]) => keyOf(head, ...args));
        for (const key of [keyOf("basic_context", ENTRY), keyOf("calories", ENTRY), keyOf("transcription", AUDIO), keyOf("events_count")]) {
            expect(nodes).not.toContain(key);
        }
        expect(nodes).toContain(keyOf("event", ENTRY));
        expect(await shownOn(phone)).toEqual(["text only on the phone", ...SHARED].sort());
        await expect(phone.interface.getEventsCount()).resolves.toBe(3);
        await expect(phone.interface.getCaloriesForEventId(ENTRY)).resolves.toMatchObject({ value: 6 });
        await stop(phone);
        await start(phone);
        await sync(phone);
        await stop(phone);
    });

    test("a diary summary of the first release which had them is kept, and folds its entries in again", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const summary = {
            type: "diary_most_important_info_summary", markdown: "- from March", summaryDate: "",
            processedTranscriptions: { [AUDIO]: "2026-03-31T00:00:00.000Z" }, updatedAt: "", model: "m", version: "1",
        };
        await changeValues(phone, [{ key: keyOf("diary_most_important_info_summary"), change: node(summary) }]);
        await start(phone);
        await expect(phone.interface.getDiarySummary()).resolves.toEqual(summary);

        phone.aiDiarySummary.updateSummary = jest.fn().mockResolvedValue({ summaryMarkdown: "- from March\n- new" });
        await addEntry(phone, "diary new");
        await runDiarySummaryPipeline(phone);
        const updated = await phone.interface.getDiarySummary();
        expect(updated.markdown).toBe("- from March\n- new");
        expect(Object.keys(updated.processedEntries)).toHaveLength(1);
        await stop(phone);
    });

    test.each([
        ["config", { type: "config", config: { help: 5, shortcuts: [] } }],
        ["ontology", { type: "ontology", ontology: "none" }],
        ["diary_most_important_info_summary", { type: "diary_most_important_info_summary", markdown: 5 }],
        ["all_events", { type: "all_events", events: [{ date: "2026-03-09T10:00:00-0700", input: "an entry without an id" }] }],
        ["all_events", { type: "all_events" }],
    ])("a value of %s which cannot be read stops the upgrade before anything is published", async (head, value) => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        await changeValues(phone, [{ key: keyOf(head), change: node(value) }]);
        for (let attempt = 0; attempt < 2; attempt += 1) {
            await expect(start(phone)).rejects.toThrow(/not a node value the graph accepts/);
        }
        await expectNothingPublished(phone, remote);
        // The old release still finds the database as it was.
        const database = await getRootDatabase(phone);
        const storage = database.getSchemaStorage();
        const pairs = await storage.global.get("identifiers_keys_map");
        const [id] = pairs.find((/** @type {*} */ pair) => String(pair[1]) === keyOf(head));
        await expect(storage.values.get(id)).resolves.toEqual(value);
        await expect(database.getGlobalVersion()).resolves.toContain("gc072a0cc");
        await database.close();
    });

    test("an entry which misses what an entry has today is listed after the upgrade as it was before", async () => {
        const remote = await makeRemote();
        const phone = await preJournalDevice("phone", remote);
        const odd = [
            { id: "nooriginalnoorig", date: "2026-05-05T10:00:00+0200", input: "text one", creator: OLD_CREATOR },
            { id: "extraextraextrae", date: "2026-05-06T10:00:00+0200", original: "text two", input: "text two", creator: { ...OLD_CREATOR, hostname: "phone", extra: "x" } },
            { id: "nodatenodatenoda", date: "Invalid DateTime", original: "text three", input: "text three", creator: OLD_CREATOR },
        ];
        await changeValues(phone, [
            { key: keyOf("all_events"), change: (value) => ({ ...value, events: [...odd, ...value.events] }) },
        ]);
        await start(phone);
        const { results } = await getEntries(phone, { page: 1, limit: 100, search: "text" });
        expect(results.map((entry) => entry.input)).toEqual(
            ["text three", "text only on the phone", "text shared 0", "text shared 2", "text two", "text one"]
        );
        await addEntry(phone, "text four");
        await expect(phone.interface.getEvent("extraextraextrae")).resolves.toMatchObject({ creator: { extra: "x" } });
        await expect(phone.interface.getBasicContextForEventId("nooriginalnoorig")).resolves.toMatchObject({ events: [odd[0]] });
        await sync(phone);
        await stop(phone);
        await start(phone);
        expect((await shownOn(phone)).length).toBe(7);
        await stop(phone);
    });
});
