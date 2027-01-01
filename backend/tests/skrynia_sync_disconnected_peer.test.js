/**
 * A disconnected device (`docs/specs/skrynia-journal-sync.md`, §Read peers and import):
 * synchronization and reset leave it out whatever its version, the entries other devices
 * already have from it stay, and the disconnected device itself does not synchronize.
 */

const { isSyncMergeAggregateError } = require("../src/generators/incremental_graph/database");
const { getRootDatabase } = require("../src/generators/incremental_graph/database");
const { createIncrementalGraph, skryniaSync } = require("../src/generators/incremental_graph");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { joinHost, makeSkryniaWorld, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(120000);

const OPTIONS = skryniaSyncOptions();

/** A leaf whose value says which device computed it. @param {string} name */
function nodeDefs(name) {
    return [{
        output: "leaf(x)", inputs: [],
        computor: async (/** @type {*} */ _i, /** @type {*} */ _o, /** @type {*} */ b) => ({ type: "entry_description", description: b[0] + " by " + name }),
        isDeterministic: false, hasSideEffects: false,
    }];
}

/** @param {*} world @param {string} name */
async function makeHost(world, name) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    const { device } = await joinHost(capabilities, world, name);
    return { name, capabilities, device };
}

/** The value of leaf(arg) on `host`, computed there unless it was imported. @param {*} host @param {string} arg */
async function pull(host, arg) {
    const db = await getRootDatabase(host.capabilities);
    try {
        return (await (await createIncrementalGraph(host.capabilities, db, nodeDefs(host.name))).pull("leaf", [arg]))?.description;
    } finally {
        await db.close();
    }
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

/** @param {*} host */
async function syncError(host) {
    return await sync(host).then(() => undefined, (error) => error);
}

/** Make `host`'s published state declare another version, as an older build left it. @param {*} world @param {*} host */
function publishedOnOlderVersion(world, host) {
    const key = skrynia.stateKey(world.install.root, host.device);
    const state = skrynia.parseDeviceState(world.store.peek(key));
    world.store.poke(key, skrynia.fromUtf8(skrynia.serializeDeviceState({ ...state, databaseVersion: "v-older" })));
}

/** @param {*} world @param {*} host */
async function disconnect(world, host) {
    await skrynia.markDeviceRemoved(world.client, world.owner, host.device);
}

describe("a disconnected device", () => {
    test("is left out of synchronization and reset, whatever its version, and what came from it stays", async () => {
        const world = await makeSkryniaWorld();
        const older = await makeHost(world, "older");
        const phone = await makeHost(world, "phone");
        await pull(older, "early");
        await sync(older);
        await pull(phone, "phone");
        await sync(phone);
        expect(await pull(phone, "early")).toBe("early by older");
        await pull(older, "late");
        await sync(older);
        publishedOnOlderVersion(world, older);

        // Connected, the version difference fails the synchronization.
        const failed = await syncError(phone);
        expect(isSyncMergeAggregateError(failed)).toBe(true);
        expect(failed.failures.map((/** @type {*} */ f) => f.hostname)).toEqual([older.device.name]);

        await disconnect(world, older);
        await sync(phone);
        expect(await skryniaSync.listResetTargets(phone.capabilities)).not.toContain("older");
        expect(await pull(phone, "early")).toBe("early by older");
        expect(await pull(phone, "late")).toBe("late by phone");
        // Its folder stays on vau.place.
        expect(world.store.peek(skrynia.stateKey(world.install.root, older.device))).toBeDefined();
    });

    test("does not synchronize and says so in plain words, publishing nothing", async () => {
        const world = await makeSkryniaWorld();
        const laptop = await makeHost(world, "laptop");
        await pull(laptop, "before");
        await sync(laptop);
        const key = skrynia.stateKey(world.install.root, laptop.device);
        const published = world.store.peek(key);
        await disconnect(world, laptop);
        await pull(laptop, "after");
        const failed = await syncError(laptop);
        expect(isSyncMergeAggregateError(failed)).toBe(true);
        expect(failed.failures).toEqual([expect.objectContaining({
            hostname: laptop.device.name, plain: expect.stringMatching(/^This device is disconnected, so it doesn't sync/),
        })]);
        expect(world.store.peek(key)).toEqual(published);
    });

    test("once reconnected, syncs as any other device, both ways", async () => {
        const world = await makeSkryniaWorld();
        const laptop = await makeHost(world, "laptop");
        const phone = await makeHost(world, "phone");
        await pull(laptop, "first");
        await sync(laptop);
        await pull(phone, "phone");
        await sync(phone);
        await disconnect(world, laptop);
        await pull(laptop, "while away");
        await pull(phone, "meanwhile");
        await sync(phone);
        expect(await pull(phone, "first")).toBe("first by laptop");

        expect(await skrynia.reconnectDevice(world.client, world.owner, laptop.device)).toBe("reconnected");
        await sync(laptop);
        await sync(phone);
        expect(await pull(laptop, "meanwhile")).toBe("meanwhile by phone");
        expect(await pull(phone, "while away")).toBe("while away by laptop");
    });
});
