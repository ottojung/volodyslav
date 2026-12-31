/**
 * Job leases (`docs/specs/skrynia-browser-runtime.md`, "Leases").
 */

const skrynia = require("../src/skrynia");
const { makeSkryniaWorld } = require("./skrynia_helpers");

/**
 * @param {Awaited<ReturnType<typeof makeSkryniaWorld>>} world
 * @param {string} label
 */
async function deviceOf(world, label) {
    const { link } = await world.invite(label);
    const { secret } = skrynia.parseInvitationLink(link);
    return await skrynia.readInvitation(world.client, secret);
}

/**
 * @param {string} device
 * @param {string} nowIso
 */
function request(device, nowIso) {
    return {
        job: "diary-summary",
        period: nowIso.slice(0, 13),
        device: skrynia.parseDeviceName(device),
        nowIso,
        untilIso: nowIso.slice(0, 14) + "30:00.000Z",
    };
}

describe("job leases", () => {
    test("one device takes the lease for the hour; another skips it, even after the job is done", async () => {
        const world = await makeSkryniaWorld();
        const a = await deviceOf(world, "a");
        const b = await deviceOf(world, "b");
        const now = "2027-01-05T14:05:00.000Z";
        const first = await skrynia.acquireLease(world.client, a.tokens.jobs, world.install.root, request(a.device, now));
        expect(first.status).toBe("acquired");
        const second = await skrynia.acquireLease(world.client, b.tokens.jobs, world.install.root, request(b.device, now));
        expect(second).toEqual({ status: "skip", holder: a.device });
        if (first.status !== "acquired") throw new Error("unreachable");
        await skrynia.finishLease(world.client, a.tokens.jobs, world.install.root, first);
        const later = "2027-01-05T14:50:00.000Z";
        const third = await skrynia.acquireLease(world.client, b.tokens.jobs, world.install.root, request(b.device, later));
        expect(third.status).toBe("skip");
    });

    test("an expired lease of a device that crashed mid-job is taken over", async () => {
        const world = await makeSkryniaWorld();
        const a = await deviceOf(world, "a");
        const b = await deviceOf(world, "b");
        await skrynia.acquireLease(world.client, a.tokens.jobs, world.install.root, request(a.device, "2027-01-05T14:05:00.000Z"));
        const taken = await skrynia.acquireLease(world.client, b.tokens.jobs, world.install.root,
            request(b.device, "2027-01-05T14:45:00.000Z"));
        expect(taken.status).toBe("acquired");
    });

    test("the next hour's lease is free again", async () => {
        const world = await makeSkryniaWorld();
        const a = await deviceOf(world, "a");
        const b = await deviceOf(world, "b");
        const first = await skrynia.acquireLease(world.client, a.tokens.jobs, world.install.root, request(a.device, "2027-01-05T14:05:00.000Z"));
        if (first.status !== "acquired") throw new Error("not acquired");
        await skrynia.finishLease(world.client, a.tokens.jobs, world.install.root, first);
        const next = await skrynia.acquireLease(world.client, b.tokens.jobs, world.install.root, request(b.device, "2027-01-05T15:01:00.000Z"));
        expect(next.status).toBe("acquired");
    });

    test("a lost reply on the lease write is settled by reading the lease", async () => {
        let lose = 0;
        const world = await makeSkryniaWorld({
            faults: ({ op, key }) => (key?.includes("/jobs/") && (op === "create" || op === "modify") && lose-- > 0
                ? "lose-reply-after-commit" : undefined),
        });
        const a = await deviceOf(world, "a");
        lose = 1;
        const outcome = await skrynia.acquireLease(world.client, a.tokens.jobs, world.install.root, request(a.device, "2027-01-05T14:05:00.000Z"));
        expect(outcome.status).toBe("acquired");
    });

    test("a device's jobs token cannot write anything but leases", async () => {
        const world = await makeSkryniaWorld();
        const a = await deviceOf(world, "a");
        await expect(world.client.create(a.tokens.jobs, skrynia.registrationKey(world.install.root, skrynia.parseDeviceName(a.device)),
            skrynia.utf8("{}"))).rejects.toThrow(/location_not_authorized/);
    });
});
