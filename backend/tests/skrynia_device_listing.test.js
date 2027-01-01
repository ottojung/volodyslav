/**
 * What the Devices page is told of each device (`skrynia_sync/device_admin.js`,
 * `docs/specs/skrynia-grants-and-devices.md`, "What the code does").
 */

const { cacheStatusOf, continuedBy } = require("../src/generators/incremental_graph/skrynia_sync/device_admin");
const skrynia = require("../src/skrynia");
const { makeSkryniaWorld } = require("./skrynia_helpers");

const LOGGER = { logger: { logWarning: jest.fn() } };

/** @param {string} device @param {string} writer @param {string} joined */
function registration(device, writer, joined) {
    return { device, label: device + " label", writer, joined };
}

describe("a device another device continues", () => {
    const registrations = [
        registration("first", "writerone", "2026-01-01T00:00:00.000Z"),
        registration("second", "writerone", "2026-02-01T00:00:00.000Z"),
        registration("third", "writerone", "2026-03-01T00:00:00.000Z"),
        registration("other", "writertwo", "2026-01-15T00:00:00.000Z"),
    ];

    test("is the one a later device registered the same writer for", () => {
        expect(continuedBy(registrations, "first")).toBe("second label");
        expect(continuedBy(registrations, "second")).toBe("third label");
        expect(continuedBy(registrations, "third")).toBeUndefined();
        expect(continuedBy(registrations, "other")).toBeUndefined();
        expect(continuedBy(registrations, "missing")).toBeUndefined();
    });

    test("reads as revoked, whatever the probe says", async () => {
        const world = await makeSkryniaWorld();
        const made = await world.invite("laptop", { browser: true });
        const admins = new Map([[made.device.name, await skrynia.readDeviceAdmin(world.client, world.install.root, made.device)]]);
        expect(await cacheStatusOf(LOGGER, world.client, admins, made.device.name, false)).toBe("active");
        expect(await cacheStatusOf(LOGGER, world.client, admins, made.device.name, true)).toBe("grants revoked");
    });
});

describe("a disconnected device", () => {
    /** @param {*} world @param {*} made */
    async function adminsOf(world, made) {
        return new Map([[made.device.name, await skrynia.readDeviceAdmin(world.client, world.install.root, made.device)]]);
    }

    test("can be reconnected while its access lives, and is disconnected for good once it is revoked", async () => {
        const world = await makeSkryniaWorld();
        const owner = { ownerToken: world.install.app.ownerToken, ownerGrantId: world.install.app.issued.grantId, root: world.install.root };
        const made = await world.invite("laptop", { browser: true });
        await skrynia.markDeviceRemoved(world.client, owner, made.device);
        expect(await cacheStatusOf(LOGGER, world.client, await adminsOf(world, made), made.device.name, false)).toBe("disconnected");
        expect(await cacheStatusOf(LOGGER, world.client, await adminsOf(world, made), made.device.name, true)).toBe("disconnected for good");
        const admin = await skrynia.readDeviceAdmin(world.client, world.install.root, made.device);
        await world.client.operation("revokeGrant", { token: admin.issuers.own.issuerToken, id: admin.issuers.own.grantId });
        expect(await cacheStatusOf(LOGGER, world.client, await adminsOf(world, made), made.device.name, false)).toBe("disconnected for good");
    });

    test("is disconnected for good once a restore emptied it", async () => {
        const world = await makeSkryniaWorld();
        const old = await world.invite("laptop", { browser: true });
        await world.invite("laptop again", { browser: true, restoreFrom: old.device });
        expect(await cacheStatusOf(LOGGER, world.client, await adminsOf(world, old), old.device.name, false)).toBe("disconnected for good");
    });
});

describe("a probe that gets no answer", () => {
    test("makes that device unknown instead of failing the listing", async () => {
        const world = await makeSkryniaWorld();
        const made = await world.invite("laptop", { browser: true });
        const admins = new Map([[made.device.name, await skrynia.readDeviceAdmin(world.client, world.install.root, made.device)]]);
        world.store.setFaults(({ op }) => op === "revokeToken" ? "lose-reply-before-commit" : undefined);
        expect(await cacheStatusOf(LOGGER, world.client, admins, made.device.name, false)).toBe("unknown");
        world.store.setFaults(undefined);
        expect(LOGGER.logger.logWarning).toHaveBeenCalled();
    });
});
