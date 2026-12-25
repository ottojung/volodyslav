/**
 * A migration which rewrites what a merge node holds, after merge records exist
 * (#1739).
 *
 * A later release may change the entry format and migrate `all_events` by
 * rewriting every entry. Those entries were written by ordinary merge records, so
 * the migration's change has to be of the ordinary rank to decide them: a legacy
 * restatement ranks below every ordinary record and would leave the Journal
 * holding the old entries while the migrated graph holds the new ones, and the
 * migration would then refuse its own target.
 *
 * The first part drives the shipped startup migration over a device whose entries
 * were all added through the entry transaction, and checks that the migrated
 * device, and a second device which synchronizes from it, see the rewritten
 * entries. The second part checks the records the migration authors: the keys
 * an ordinary record decides at the ordinary rank (`migration`), every other key
 * restated at the legacy rank (`bootstrap`), so pre-merge data still ranks low.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

/** @type {((value: any) => any) | undefined} */
let mockRewriteAllEvents;

jest.mock("../src/generators/incremental_graph/migration", () => {
    const real = jest.requireActual("../src/generators/incremental_graph/migration");
    return {
        ...real,
        /** @param {*} capabilities @param {*} mergeOf */
        migrationCallback: (capabilities, mergeOf) => {
            const inner = real.migrationCallback(capabilities, mergeOf);
            /** @param {*} storage */
            return async (storage) => {
                const rewrite = mockRewriteAllEvents;
                if (rewrite === undefined) {
                    return inner(storage);
                }
                // The shipped callback, except that `all_events` is replaced by the
                // rewritten list instead of kept: what a later entry-format
                // migration would do.
                const rewriting = new Proxy(storage, {
                    get(target, property) {
                        if (property === "keep") {
                            /** @param {*} nodeKey */
                            return async (nodeKey) => {
                                const resolved = await target.resolveNodeKey(nodeKey);
                                if (resolved !== undefined && String(resolved.head) === "all_events") {
                                    const rewritten = rewrite(await target.get(nodeKey));
                                    return target.replace(nodeKey, async () => rewritten);
                                }
                                return target.keep(nodeKey);
                            };
                        }
                        const member = target[property];
                        return typeof member === "function" ? member.bind(target) : member;
                    },
                });
                return inner(rewriting);
            };
        },
    };
});

const { makeInterface } = require("../src/generators/interface");
const { getRootDatabase, LIVE_DATABASE_WORKING_PATH } = require("../src/generators/incremental_graph");
const {
    admitIntoFolds,
    mergeStateOf,
    makeAuthorityTime,
    makeJournalFrontierFromText,
    makeJournalReplica,
    makeMergeEvent,
    makeReplicaSource,
    makeValueEvent,
} = require("../src/generators/incremental_graph/journal");
const { mergeIntentsOf } = require("../src/generators/incremental_graph/migration_merge");
const { defaultMergeOf } = require("./merge_rules_helpers");
const { transaction } = require("../src/event_log_storage");
const eventId = require("../src/event/id");
const { fromISOString } = require("../src/datetime");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { ensureLiveDatabaseDirectory, stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(180000);

afterEach(() => {
    mockRewriteAllEvents = undefined;
});

/**
 * @param {string} id
 * @param {string} text
 * @returns {object}
 */
function makeEvent(id, text) {
    return {
        id: eventId.fromString(id),
        date: fromISOString("2024-01-01T00:00:00.000Z"),
        original: text,
        input: text,
        creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
    };
}

/**
 * Push an empty commit as `branch` to `remote`, creating the bare remote first when
 * `remote` is null.
 * @param {string | null} existingRemote
 * @param {string} branch
 * @returns {Promise<string>}
 */
async function pushEmptyBranch(existingRemote, branch) {
    const capabilities = getMockedRootCapabilities();
    const remote = existingRemote ?? path.join(fs.mkdtempSync(path.join(os.tmpdir(), "future-migration-remote-")), "remote.git");
    const workTree = fs.mkdtempSync(path.join(os.tmpdir(), "future-migration-seed-"));
    const git = (/** @type {string[]} */ ...args) =>
        capabilities.git.call("-C", workTree, "-c", "user.name=v", "-c", "user.email=v", ...args);
    try {
        if (existingRemote === null) {
            await capabilities.git.call("init", "--bare", "--quiet", "--", remote);
        }
        await capabilities.git.call("init", "--quiet", "--initial-branch", branch, "--", workTree);
        await git("commit", "--quiet", "--allow-empty", "-m", "seed");
        await git("remote", "add", "origin", "--", remote);
        await git("push", "--quiet", "origin", branch);
    } finally {
        fs.rmSync(workTree, { recursive: true, force: true });
    }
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
    const emptyDb = await getRootDatabase(capabilities);
    await emptyDb.close();
    capabilities.interface = makeInterface(() => capabilities);
    await capabilities.interface.ensureInitialized();
    await pushEmptyBranch(remote, hostname + "-main");
    return capabilities;
}

/**
 * @param {*} device
 * @param {string} id
 * @param {string} text
 */
async function addEntry(device, id, text) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await transaction(device, async (storage) => {
        storage.addEntry(makeEvent(id, text), []);
    });
}

/** @param {*} device */
async function sync(device) {
    device.datetime.advanceByDuration(fromMinutes(1));
    await device.interface.synchronizeDatabase();
}

/**
 * @param {*} device
 * @returns {Promise<Array<string>>}
 */
async function entriesOf(device) {
    const events = await device.interface.getAllEvents();
    return events.map((/** @type {*} */ event) => eventId.toString(event.id) + "=" + event.original);
}

/**
 * Restart `device` on a database whose stored version is older, so that startup
 * runs the migration.
 * @param {*} device
 */
async function restartWithMigration(device) {
    await device.interface._database.close();
    const database = await getRootDatabase(device);
    await database.getSchemaStorage().global.put("version", "0.0.0-previous");
    await database.close();
    device.interface = makeInterface(() => device);
    await device.interface.ensureInitialized();
}

describe("a migration which rewrites entries written by merge records", () => {
    test("the rewritten entries are in the Journal, on this device and on one that syncs from it", async () => {
        const remote = await pushEmptyBranch(null, "main");
        const a = await makeDevice("host-a", remote);
        await addEntry(a, "e1", "old text 1");
        await addEntry(a, "e2", "old text 2");
        await addEntry(a, "e3", "old text 3");
        await sync(a);

        // The migration rewrites every entry's text and drops e3.
        mockRewriteAllEvents = (value) => ({
            ...value,
            events: value.events
                .filter((/** @type {*} */ event) => event.id !== "e3")
                .map((/** @type {*} */ event) => ({ ...event, original: event.original.replace("old", "new") })),
        });
        await restartWithMigration(a);
        mockRewriteAllEvents = undefined;
        expect(await entriesOf(a)).toEqual(["e1=new text 1", "e2=new text 2"]);

        await sync(a);
        const b = await makeDevice("host-b", remote);
        await sync(b);
        expect(await entriesOf(b)).toEqual(["e1=new text 1", "e2=new text 2"]);

        await addEntry(a, "e4", "text 4");
        await sync(a);
        await sync(b);
        expect(await entriesOf(a)).toEqual(["e1=new text 1", "e2=new text 2", "e4=text 4"]);
        expect(await entriesOf(b)).toEqual(["e1=new text 1", "e2=new text 2", "e4=text 4"]);
    });
});

describe("the merge records a migration authors", () => {
    const ALL_EVENTS = { head: "all_events", args: [] };
    const A = "aaaaaaaaa";
    const NOW = "2024-01-01T00:00:00.000Z";

    /**
     * @param {string} id
     * @param {string} text
     */
    function entry(id, text) {
        return {
            id,
            date: NOW,
            original: text,
            input: text,
            creator: { name: "test", uuid: "00000000-0000-0000-0000-000000000001", version: "0.0.0", hostname: "test-host" },
        };
    }

    /**
     * @param {number} sequence
     * @param {number} physical
     */
    function fields(sequence, physical) {
        const context = sequence > 1 ? [[A, String(sequence - 1)]] : [];
        const authorityTime = makeAuthorityTime(physical, "0");
        if (authorityTime instanceof Error) throw authorityTime;
        return { id: A + ":" + sequence, context: makeJournalFrontierFromText(context), authorityTime, node: ALL_EVENTS };
    }

    /**
     * @param {number} sequence
     * @param {number} physical
     * @param {Array<object>} put
     * @param {string} reason
     */
    function merge(sequence, physical, put, reason) {
        const record = makeMergeEvent(fields(sequence, physical), { put, remove: [] }, NOW, reason);
        if (record instanceof Error) throw record;
        return record;
    }

    /**
     * The converted history as the migration reads it.
     * @param {Array<object>} records - One writer's stream.
     */
    function carriedBy(records) {
        const replica = makeJournalReplica([[records[0].id.author, records]]);
        if (replica instanceof Error) throw replica;
        return makeReplicaSource(replica);
    }

    /**
     * @param {Array<object>} records
     * @param {Array<object>} events
     */
    async function intentsOf(records, events) {
        return (await mergeIntentsOf(carriedBy(records), {
            mergeOf: defaultMergeOf,
            targets: [{ node: ALL_EVENTS, value: { type: "all_events", events }, modifiedAt: NOW }],
            preserved: async () => undefined,
        }))
            .map((intent) => ({
                reason: intent.reason,
                put: intent.change.put.map((/** @type {*} */ element) => element.id + "=" + element.original),
                remove: intent.change.remove,
            }));
    }

    test("a database written before merge records restates every entry at the legacy rank", async () => {
        const head = makeValueEvent(
            fields(1, 100), "1-abcdefghi",
            { type: "all_events", events: [entry("e1", "one"), entry("e2", "two")] },
            NOW, NOW, "compute"
        );
        if (head instanceof Error) throw head;
        expect(await intentsOf([head], [entry("e1", "one"), entry("e2", "two")])).toEqual([
            { reason: "bootstrap", put: ["e1=one", "e2=two"], remove: [] },
        ]);
    });

    test("the restatement goes toward the target, and the ordinary change covers what it cannot change", async () => {
        // e1 was restated by an earlier upgrade only, e2 and e3 were written by
        // entry operations. The migration rewrites e1 and e2, drops e3 and adds e4.
        // The restatement names every change toward the target, but it ranks below
        // the entry operations, so e2 and e3 are left to the ordinary change.
        const records = [
            merge(1, 100, [entry("e1", "old 1")], "bootstrap"),
            merge(2, 200, [entry("e2", "old 2"), entry("e3", "old 3")], "operation"),
        ];
        expect(await intentsOf(records, [entry("e1", "new 1"), entry("e2", "new 2"), entry("e4", "four")])).toEqual([
            { reason: "bootstrap", put: ["e1=new 1", "e2=new 2", "e4=four"], remove: ["e3"] },
            { reason: "migration", put: ["e2=new 2"], remove: ["e3"] },
        ]);
        // Authored above the carried records, they make the fold hold the target.
        const target = [entry("e1", "new 1"), entry("e2", "new 2"), entry("e4", "four")];
        const authored = (await mergeIntentsOf(carriedBy(records), {
            mergeOf: defaultMergeOf,
            targets: [{ node: ALL_EVENTS, value: { type: "all_events", events: target }, modifiedAt: NOW }],
            preserved: async () => undefined,
        })).map((intent, index) => {
            const record = makeMergeEvent(fields(3 + index, 300 + index), intent.change, NOW, intent.reason);
            if (record instanceof Error) throw record;
            return record;
        });
        const folds = new Map();
        for (const record of [...records, ...authored]) admitIntoFolds(folds, record, defaultMergeOf);
        const fold = folds.values().next().value;
        const rule = defaultMergeOf(ALL_EVENTS);
        expect(rule.valueOf(mergeStateOf(fold, rule, "all_events"))).toEqual({ type: "all_events", events: target });
    });

    describe("a target schema which gives a node with merge records no merge rule", () => {
        const noRules = () => undefined;
        const KEY = JSON.stringify(ALL_EVENTS);
        const EMPTY = { type: "all_events", events: [] };
        const MERGED = { type: "all_events", events: [entry("e1", "one")] };
        /**
         * @param {number} sequence
         * @param {number} physical
         * @param {string} reason
         */
        const valueEvent = (sequence, physical, reason) => {
            const head = makeValueEvent(fields(sequence, physical), "1-abcdefghi", EMPTY, NOW, NOW, reason);
            if (head instanceof Error) throw head;
            return head;
        };
        /**
         * Migrate with the target schema giving no rule, the migration keeping the
         * node with the value `kept`, or not keeping it when `kept` is undefined.
         * @param {Array<object>} records
         * @param {object | undefined} kept
         */
        const migrate = (records, kept) =>
            mergeIntentsOf(carriedBy(records), {
                mergeOf: noRules, targets: [], preserved: async (key) => (key === KEY ? kept : undefined),
            });

        test("refuses to keep the node while a merge record decides its value", async () => {
            const records = [valueEvent(1, 100, "compute"), merge(2, 200, [entry("e1", "one")], "operation")];
            await expect(migrate(records, MERGED)).rejects.toThrow(/no merge rule/);
        });

        test("refuses it too when the head outranks every merge record but does not hold the value", async () => {
            // A reset which only fixes the node's identity writes such a head, holding the
            // rule's value of no change, while the merges below it still make the value.
            const records = [
                valueEvent(1, 100, "compute"), merge(2, 200, [entry("e1", "one")], "operation"), valueEvent(3, 300, "reset"),
            ];
            await expect(migrate(records, MERGED)).rejects.toThrow(/no merge rule/);
        });

        test("lets the migration replace the node, or carry a removed family's history", async () => {
            const records = [valueEvent(1, 100, "compute"), merge(2, 200, [entry("e1", "one")], "operation")];
            // `replace` authors an M1 ValueEvent; a removed family is not target-present.
            await expect(migrate(records, undefined)).resolves.toEqual([]);
        });

        test("keeps the node when its selected ValueEvent holds the value kept", async () => {
            const records = [
                valueEvent(1, 100, "compute"), merge(2, 200, [entry("e1", "one")], "operation"), valueEvent(3, 300, "migration"),
            ];
            await expect(migrate(records, EMPTY)).resolves.toEqual([]);
        });
    });

    test("a migration which changes nothing authors nothing", async () => {
        const records = [merge(1, 100, [entry("e1", "one")], "operation")];
        expect(await intentsOf(records, [entry("e1", "one")])).toEqual([]);
    });
});
