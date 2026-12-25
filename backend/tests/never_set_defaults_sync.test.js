/**
 * Reading a value nobody has set on a device gives its default and records nothing,
 * so at the next synchronization it cannot replace the value another device set.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const express = require("express");
const request = require("supertest");

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const { fromMinutes } = require("../src/datetime/duration");
const { makeRouter } = require("../src/routes/graph");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(120000);

/**
 * @param {string} remote
 * @param {string} branch
 */
async function pushEmptyBranch(remote, branch) {
    const { git } = getMockedRootCapabilities();
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "never-set-seed-"));
    await git.call("init", "--quiet", "--initial-branch", branch, "--", workTree);
    await git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", "commit", "--quiet", "--allow-empty", "-m", "seed");
    await git.call("-C", workTree, "push", "--quiet", remote, branch);
    fs.rmSync(workTree, { recursive: true, force: true });
}

async function makeRemote() {
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "never-set-remote-")), "remote.git");
    await getMockedRootCapabilities().git.call("init", "--bare", "--quiet", "--", remote);
    await pushEmptyBranch(remote, "main");
    return remote;
}

/**
 * @param {string} hostname
 * @param {string} remote
 */
async function makeDevice(hostname, remote) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => hostname;
    capabilities.environment.generatorsRepository = () => remote;
    ensureLiveDatabaseDirectory(capabilities);
    await capabilities.deleter.deleteDirectory(
        path.join(capabilities.environment.workingDirectory(), LIVE_DATABASE_WORKING_PATH)
    );
    await (await getRootDatabase(capabilities)).close();
    capabilities.interface = makeInterface(() => capabilities);
    await capabilities.interface.ensureInitialized();
    await pushEmptyBranch(remote, hostname + "-main");
    return capabilities;
}

const SUMMARY = {
    type: "diary_most_important_info_summary",
    markdown: "Important.",
    summaryDate: "2024-01-01T00:00:00.000Z",
    processedEntries: { a: "2024-01-01T00:00:00.000Z" },
    updatedAt: "2024-01-01T00:00:00.000Z",
    model: "model",
    version: "1",
};
const CONFIG = { help: "mine", shortcuts: [] };
const ONTOLOGY = { types: [{ name: "food", description: "eaten" }], modifiers: [] };

const NODES = [
    {
        head: "config",
        value: CONFIG,
        unset: null,
        set: (/** @type {*} */ iface, /** @type {*} */ value) => iface.setConfig(value),
        get: (/** @type {*} */ iface) => iface.getConfig(),
    },
    {
        head: "ontology",
        value: ONTOLOGY,
        unset: { types: [], modifiers: [] },
        set: (/** @type {*} */ iface, /** @type {*} */ value) => iface.setOntology(value),
        get: (/** @type {*} */ iface) => iface.getOntology(),
    },
    {
        head: "diary_most_important_info_summary",
        value: SUMMARY,
        unset: expect.objectContaining({ markdown: "None recorded.", processedEntries: {} }),
        set: (/** @type {*} */ iface, /** @type {*} */ value) => iface.setDiarySummary(value),
        get: (/** @type {*} */ iface) => iface.getDiarySummary(),
    },
];

describe.each(NODES)("$head", ({ head, value, unset, set, get }) => {
    test("survives another device reading it before its first synchronization", async () => {
        const remote = await makeRemote();
        const setter = await makeDevice("host-a", remote);
        await set(setter.interface, value);
        setter.datetime.advanceByDuration(fromMinutes(5));
        await setter.interface.synchronizeDatabase();

        const reader = await makeDevice("host-b", remote);
        reader.datetime.advanceByDuration(fromMinutes(60));
        await expect(get(reader.interface)).resolves.toEqual(unset);
        await reader.interface.pullGraphNode(head);
        await expect(reader.interface.getFreshness(head)).resolves.toBeUndefined();

        for (const device of [reader, setter, reader]) {
            device.datetime.advanceByDuration(fromMinutes(60));
            await device.interface.synchronizeDatabase();
        }
        await expect(get(setter.interface)).resolves.toEqual(value);
        await expect(get(reader.interface)).resolves.toEqual(value);
    });

    test("can be set after its default was read, and is pulled over HTTP either way", async () => {
        const device = await makeDevice("host-a", await makeRemote());
        const app = express().use(makeRouter(device));

        const before = await request(app).post("/graph/nodes/" + head);
        expect(before.status).toBe(200);
        expect(before.body).toMatchObject({ head, args: [], createdAt: null, modifiedAt: null });
        expect(before.body.value.type).toBe(head);
        expect((await request(app).get("/graph/nodes/" + head)).status).toBe(404);

        await get(device.interface);
        await set(device.interface, value);
        await expect(get(device.interface)).resolves.toEqual(value);
        const after = await request(app).post("/graph/nodes/" + head);
        expect(after.body).toMatchObject({ head, freshness: "up-to-date" });
    });
});
