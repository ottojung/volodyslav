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

    test("reads as removed, whatever the probe says", async () => {
        const world = await makeSkryniaWorld();
        const made = await world.invite("laptop", { browser: true });
        const admins = new Map([[made.device.name, await skrynia.readDeviceAdmin(world.client, world.install.root, made.device)]]);
        expect(await cacheStatusOf(LOGGER, world.client, admins, made.device.name, false)).toBe("active");
        expect(await cacheStatusOf(LOGGER, world.client, admins, made.device.name, true)).toBe("removed, grants revoked");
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
