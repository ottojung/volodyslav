/**
 * What everyday use adds to the Journal, which is kept forever, must not grow with
 * the number of entries: showing the entry list after a change must not store another
 * copy of the list, and the hourly diary summary must not write something down about
 * every diary entry it has already seen.
 */
const { ensureLiveDatabaseDirectory, stubEnvironment, stubLogger, stubDatetime } = require("./stubs");
const { getMockedRootCapabilities } = require("./spies");
const { createEntry, getEntries } = require("../src/entry");
const { runDiarySummaryPipeline } = require("../src/jobs/diary_summary");
const { makeFromData } = require("../src/filesystem").file_ref;

function getTestCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubEnvironment(capabilities);
    stubLogger(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

async function journalBytes(capabilities) {
    const journal = capabilities.interface._database.getSchemaStorage().journal;
    let bytes = 0;
    for await (const key of journal.keys()) {
        if (String(key).startsWith("record|")) {
            bytes += JSON.stringify(await journal.get(key)).length;
        }
    }
    return bytes;
}

async function growthPerEntry(capabilities, isListed) {
    const before = await journalBytes(capabilities);
    for (let i = 0; i < 10; i++) {
        await createEntry(capabilities, { original: "text more", input: "text more" });
        if (isListed) {
            await getEntries(capabilities, { page: 1, limit: 20 });
        }
    }
    return (await journalBytes(capabilities) - before) / 10;
}

test("one more entry adds about one entry to the Journal, also when the list is shown", async () => {
    const capabilities = getTestCapabilities();
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.interface.ensureInitialized();
    for (let i = 0; i < 150; i++) {
        await createEntry(capabilities, { original: "text " + "word ".repeat(40), input: "text " + "word ".repeat(40) });
    }
    await getEntries(capabilities, { page: 1, limit: 20 });
    const quiet = await growthPerEntry(capabilities, false);
    const listed = await growthPerEntry(capabilities, true);
    expect({ listed: listed < 20 * quiet, quiet: Math.round(quiet), listedBytes: Math.round(listed) })
        .toEqual({ listed: true, quiet: Math.round(quiet), listedBytes: Math.round(listed) });
}, 60000);

test("the hourly diary summary adds nothing to the Journal for entries it has nothing new to read from", async () => {
    const capabilities = getTestCapabilities();
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.interface.ensureInitialized();
    capabilities.aiDiarySummary.updateSummary = jest.fn().mockResolvedValue({ summaryMarkdown: "- summary" });
    for (let i = 0; i < 5; i++) {
        await createEntry(capabilities, { original: "diary typed", input: "diary typed" });
        // A recording nobody has had transcribed.
        await createEntry(
            capabilities,
            { original: "diary [audiorecording]", input: "diary [audiorecording]" },
            [makeFromData("memo.mp3", async () => Buffer.from("audio"))]
        );
    }
    await runDiarySummaryPipeline(capabilities);
    expect(capabilities.aiDiarySummary.updateSummary).toHaveBeenCalledTimes(5);

    await createEntry(capabilities, { original: "text other", input: "text other" });
    const before = await journalBytes(capabilities);
    await runDiarySummaryPipeline(capabilities);
    expect(await journalBytes(capabilities) - before).toBe(0);
    expect(capabilities.aiDiarySummary.updateSummary).toHaveBeenCalledTimes(5);
}, 60000);

test("the hourly diary summary adds nothing to the Journal for entries it cannot finish", async () => {
    const capabilities = getTestCapabilities();
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.interface.ensureInitialized();
    capabilities.aiDiarySummary.updateSummary = jest.fn().mockRejectedValue(new Error("quota"));
    for (let i = 0; i < 3; i++) {
        await createEntry(capabilities, { original: "diary typed", input: "diary typed" });
        await createEntry(capabilities, { original: "diary", input: "diary" });
    }
    await runDiarySummaryPipeline(capabilities);

    await createEntry(capabilities, { original: "text other", input: "text other" });
    const before = await journalBytes(capabilities);
    await runDiarySummaryPipeline(capabilities);
    expect(await journalBytes(capabilities) - before).toBe(0);
    expect(capabilities.aiDiarySummary.updateSummary).toHaveBeenCalledTimes(6);
}, 60000);

test("showing the context of an entry adds nothing to the Journal", async () => {
    const capabilities = getTestCapabilities();
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.interface.ensureInitialized();
    for (let i = 0; i < 5; i++) {
        await createEntry(capabilities, { original: "text #work", input: "text #work" });
    }
    const events = await capabilities.interface.getAllEvents();
    await capabilities.interface.getDeletedEntryIds();
    const before = await journalBytes(capabilities);
    for (const event of events) {
        const context = await capabilities.interface.getBasicContextForEventId(event.id.identifier);
        expect(context.events).toHaveLength(5);
    }
    expect(await journalBytes(capabilities) - before).toBe(0);
}, 60000);
