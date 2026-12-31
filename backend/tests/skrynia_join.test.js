/**
 * Joining through an invitation link writes nothing until the invitation was read, and
 * the transport store appears whole or not at all (`skrynia_sync/join.js`): a join that
 * fails, with vau.place out of reach or killed halfway, leaves the installation not
 * joined, and the same link opens it afterwards.
 */

const { skryniaSync } = require("../src/generators/incremental_graph");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");
const { makeSkryniaWorld } = require("./skrynia_helpers");

jest.setTimeout(60000);

function hostCapabilities() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    return capabilities;
}

/** A world whose grant service can be taken out of reach. */
async function makeWorld() {
    const reach = { offline: false };
    const world = await makeSkryniaWorld({ faults: () => (reach.offline ? "lose-reply-before-commit" : undefined) });
    return { world, reach };
}

/** @param {*} capabilities */
async function settingsOf(capabilities) {
    const { store, settings } = await skryniaSync.openJoinedTransport(capabilities);
    await store.close();
    return settings;
}

describe("joining through an invitation link", () => {
    test("with vau.place out of reach creates nothing, and the link opens it later", async () => {
        const { world, reach } = await makeWorld();
        const { link } = await world.invite("phone");
        const capabilities = hostCapabilities();
        capabilities.grantTransport = world.store.transport;
        reach.offline = true;
        await expect(skryniaSync.joinWithInvitationLink(capabilities, link)).rejects.toThrow(/injected/);
        expect(await skryniaSync.isSkryniaTransportSelected(capabilities)).toBe(false);
        reach.offline = false;
        const joined = await skryniaSync.joinWithInvitationLink(capabilities, link);
        expect(await skryniaSync.isSkryniaTransportSelected(capabilities)).toBe(true);
        expect((await settingsOf(capabilities)).device).toEqual(joined.device);
    });

    test("killed before the store got its name leaves it not joined, and the link opens it afterwards", async () => {
        const { world } = await makeWorld();
        const { link } = await world.invite("phone");
        const capabilities = hostCapabilities();
        capabilities.grantTransport = world.store.transport;
        const move = capabilities.mover.moveDirectory;
        capabilities.mover.moveDirectory = async () => { throw new Error("killed"); };
        await expect(skryniaSync.joinWithInvitationLink(capabilities, link)).rejects.toThrow(/killed/);
        expect(await skryniaSync.isSkryniaTransportSelected(capabilities)).toBe(false);
        capabilities.mover.moveDirectory = move;
        const joined = await skryniaSync.joinWithInvitationLink(capabilities, link);
        expect((await settingsOf(capabilities)).device).toEqual(joined.device);
    });

    test("a store an earlier release left with no settings is removed, and the join goes on", async () => {
        const { world } = await makeWorld();
        const { link } = await world.invite("phone");
        const capabilities = hostCapabilities();
        capabilities.grantTransport = world.store.transport;
        const left = await skryniaSync.openTransportStore(capabilities);
        await left.close();
        expect(await skryniaSync.isSkryniaTransportSelected(capabilities)).toBe(true);
        const joined = await skryniaSync.joinWithInvitationLink(capabilities, link);
        expect((await settingsOf(capabilities)).device).toEqual(joined.device);
    });

    test("an installation that joined refuses a second link, and keeps its own", async () => {
        const { world } = await makeWorld();
        const first = await world.invite("phone");
        const second = await world.invite("tablet");
        const capabilities = hostCapabilities();
        capabilities.grantTransport = world.store.transport;
        const joined = await skryniaSync.joinWithInvitationLink(capabilities, first.link);
        await expect(skryniaSync.joinWithInvitationLink(capabilities, second.link)).rejects.toThrow(/already joined/);
        expect((await settingsOf(capabilities)).device).toEqual(joined.device);
    });
});
