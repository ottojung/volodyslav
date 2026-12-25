/**
 * An owner device deletes the invitations it wrote once their devices register or
 * once they expire (docs/specs/skrynia-grants-and-devices.md, "Joining", step 6).
 */

const skrynia = require("../src/skrynia");
const { skryniaSync } = require("../src/generators");
const { makeSkryniaWorld } = require("./skrynia_helpers");

function makeValueStore() {
    const values = new Map();
    return {
        async readValue(name) { return values.get(name); },
        async writeValue(name, value) { values.set(name, value); },
    };
}

async function exists(client, key) {
    try {
        await client.head(key);
        return true;
    } catch (error) {
        if (skrynia.isRefusal(error, "object_not_found")) return false;
        throw error;
    }
}

describe("invitation clean-up", () => {
    test("deletes an invitation once its device registers, and the rest once they expire", async () => {
        const world = await makeSkryniaWorld();
        const store = makeValueStore();
        const first = await world.invite("first");
        const second = await world.invite("second");
        const expires = "2027-01-06T10:00:00.000Z";
        await skryniaSync.rememberInvitation(store, { key: first.invitationKey, device: first.device.name, expires });
        await skryniaSync.rememberInvitation(store, { key: second.invitationKey, device: second.device.name, expires });

        await world.client.create(world.owner.ownerToken,
            skrynia.registrationKey(world.owner.root, first.device), skrynia.utf8("{}"));
        expect(await skryniaSync.cleanUpInvitations(world.client, world.owner, store, "2026-12-24T00:00:00.000Z")).toBe(1);
        expect(await exists(world.client, first.invitationKey)).toBe(false);
        expect(await exists(world.client, second.invitationKey)).toBe(true);

        expect(await skryniaSync.cleanUpInvitations(world.client, world.owner, store, "2027-01-07T00:00:00.000Z")).toBe(1);
        expect(await exists(world.client, second.invitationKey)).toBe(false);
        expect(await skryniaSync.cleanUpInvitations(world.client, world.owner, store, "2027-01-08T00:00:00.000Z")).toBe(0);
    });

    test("a device without the invitation grant deletes nothing", async () => {
        const world = await makeSkryniaWorld();
        const store = makeValueStore();
        const made = await world.invite("plain");
        await skryniaSync.rememberInvitation(store, { key: made.invitationKey, device: made.device.name, expires: "2000-01-01T00:00:00.000Z" });
        const plain = { ...world.owner, inviteToken: undefined };
        expect(await skryniaSync.cleanUpInvitations(world.client, plain, store, "2026-12-24T00:00:00.000Z")).toBe(0);
        expect(await exists(world.client, made.invitationKey)).toBe(true);
    });
});
