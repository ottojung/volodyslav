/**
 * A removed device that stopped on another version (`docs/specs/skrynia-journal-sync.md`,
 * §Read peers and import): its folder can never be published again, so it is skipped
 * rather than failing every synchronization. A removed device on this device's version
 * is still read, and a device that is not removed still fails for its version.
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

/** Make `host`'s published state declare another version, as an older build left it. @param {*} world @param {*} host */
function publishedOnOlderVersion(world, host) {
    const key = skrynia.stateKey(world.install.root, host.device);
    const state = skrynia.parseDeviceState(world.store.peek(key));
    world.store.poke(key, skrynia.fromUtf8(skrynia.serializeDeviceState({ ...state, databaseVersion: "v-older" })));
}

/** @param {*} world @param {*} host */
async function remove(world, host) {
    await skrynia.removeDeviceAndCache(world.client, world.owner, host.device);
}

describe("a removed device on another version", () => {
    test("is skipped, while a removed device on this version is still read", async () => {
        const world = await makeSkryniaWorld();
        const older = await makeHost(world, "older");
        const same = await makeHost(world, "same");
        await pull(older, "older");
        await sync(older);
        await pull(same, "same");
        // A Node install publishes what it imported at its next synchronization.
        await sync(same);
        await sync(same);
        await remove(world, same);
        // Saved after the last synchronization that carried older's entries to a device
        // still on this version.
        await pull(older, "late");
        await sync(older);
        publishedOnOlderVersion(world, older);
        const phone = await makeHost(world, "phone");
        await pull(phone, "phone");

        // Not removed: the version difference fails the synchronization, as before.
        const failed = await sync(phone).then(() => undefined, (error) => error);
        expect(isSyncMergeAggregateError(failed)).toBe(true);
        expect(failed.failures.map((/** @type {*} */ f) => f.hostname)).toEqual([older.device.name]);
        expect(failed.failures[0].message).toMatch(/different database version/);

        // Removed, it is skipped; the removed device on this version was read all along.
        await remove(world, older);
        await sync(phone);
        expect(await pull(phone, "same")).toBe("same by same");
        expect(await pull(phone, "older")).toBe("older by older");
        expect(await pull(phone, "late")).toBe("late by phone");
    });
});
