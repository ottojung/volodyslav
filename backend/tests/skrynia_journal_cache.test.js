/**
 * Old Journal rows of a browser database dropped to its cache folder on vau.place and
 * read back (`docs/specs/skrynia-local-storage-limit.md`, "The stub", "What may be
 * dropped", "Readers of local Journal rows", "Crash points").
 *
 * Every host is a browser database on an in-memory grant service. Two values of
 * 600 KiB make the first publish seal a segment, so its rows count as synced.
 */

const {
    getRootDatabase, GRAPH_SCHEME_KEY, isMissingDataError, isSyncMergeAggregateError, parseGraphScheme,
} = require("../src/generators/incremental_graph/database");
const {
    createIncrementalGraph, journalCache, makeIdentityJournalFormatCodec, resetJournalReceiverToSnapshot, runMigration,
    skryniaSync, valueCache,
} = require("../src/generators/incremental_graph");
const journalStore = require("../src/generators/incremental_graph/journal_store");
const journalRowsRaw = require("../src/generators/incremental_graph/database/journal_rows_raw");
const { journalSequenceToString, makeJournalAuthor } = require("../src/generators/incremental_graph/journal");
const { makeCurrentInputKeysOfNode } = require("../src/generators/incremental_graph/journal_bootstrap_startup");
const skrynia = require("../src/skrynia");
const { fromMinutes } = require("../src/datetime/duration");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger, stubRandomSeed } = require("./stubs");
const { joinHost, makeSkryniaWorld, NO_MERGE_RULES, skryniaSyncOptions } = require("./skrynia_helpers");

jest.setTimeout(900000);

const OPTIONS = skryniaSyncOptions();

/** @param {*} host */
function nodeDefs(host) {
    return [
        {
            output: "small(x)", inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: "small " + b[0] + " " + String(host.edits[b[0]] ?? 0) }),
            isDeterministic: false, hasSideEffects: false,
        },
        {
            output: "wrap(x)", inputs: ["small(x)"],
            computor: async (i) => ({ type: "entry_description", description: "wrap " + String(i[0]?.description) }),
            isDeterministic: true, hasSideEffects: false,
        },
        {
            output: "big(x)", inputs: [],
            computor: async (_i, _o, b) => ({ type: "entry_description", description: String(b[0]).repeat(600 * 1024) }),
            isDeterministic: false, hasSideEffects: false,
        },
    ];
}

/** @param {*} world @param {string} label @param {number} seed */
async function makeHost(world, label, seed) {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    stubRandomSeed(capabilities, seed);
    capabilities.levelDatabase = { ...capabilities.levelDatabase, databaseKind: "browser" };
    const { device } = await joinHost(capabilities, world, label);
    return { label, capabilities, device, world, edits: {} };
}

/**
 * @template T
 * @param {*} host
 * @param {(db: *) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withDb(host, fn) {
    const db = await getRootDatabase(host.capabilities);
    try { return await fn(db); } finally { await db.close(); }
}

/** @param {*} host @param {(graph: *) => Promise<void>} fn */
async function withGraph(host, fn) {
    await withDb(host, async (db) => { await fn(await createIncrementalGraph(host.capabilities, db, nodeDefs(host))); });
}

/** @param {*} host */
async function sync(host) {
    host.capabilities.datetime.advanceByDuration(fromMinutes(1));
    await skryniaSync.synchronizeSkryniaNoLock(host.capabilities, OPTIONS);
}

/** @param {*} host @param {Array<string>} names */
async function entries(host, names) {
    await withGraph(host, async (graph) => { for (const name of names) await graph.pull("wrap", [name]); });
}

/** @param {*} host @param {Array<string>} names */
async function edit(host, names) {
    await withGraph(host, async (graph) => {
        for (const name of names) {
            host.edits[name] = (host.edits[name] ?? 0) + 1;
            await graph.invalidate("small", [name]);
            await graph.pull("wrap", [name]);
        }
    });
}

/** @param {number} from @param {number} to @param {string} prefix */
function names(from, to, prefix) {
    return Array.from({ length: to - from }, (_, i) => prefix + String(from + i));
}

/** A browser host whose first publish sealed a segment. @param {*} [options] */
async function sealedHost(options) {
    const world = await makeSkryniaWorld(options);
    const host = await makeHost(world, "a", 1000);
    await entries(host, names(0, 20, "s"));
    await withGraph(host, async (graph) => { await graph.pull("big", ["p"]); await graph.pull("big", ["q"]); });
    await entries(host, names(20, 25, "s"));
    await sync(host);
    return { world, host };
}

/** Drop every run that may be dropped now. @param {*} host */
async function dropAll(host) {
    const outcomes = [];
    for (const run of await journalCache.journalDropCandidates(host.capabilities)) {
        outcomes.push({ run, outcome: await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to) });
    }
    return outcomes;
}

/** Every Journal row of both replicas, dropped ones read back, and every value. @param {*} host */
async function localView(host) {
    return await skryniaSync.withMaintenanceFetching(host.capabilities, async () => withDb(host, async (db) => {
        /** @type {Record<string, unknown>} */
        const out = {};
        for (const replica of ["x", "y"]) {
            const storage = db.schemaStorageForReplica(replica);
            const ranges = journalStore.rangesOfJournal(storage.journal);
            const lengths = await journalStore.readRetainedLengths(ranges);
            if (lengths instanceof Error) throw lengths;
            for (const [author, length] of lengths) {
                const last = BigInt(journalSequenceToString(length));
                for await (const [key, text] of journalStore.resolvedRecordRows(ranges, author, BigInt(1), last, journalStore.currentJournalItemFetcher())) {
                    expect(journalStore.looksLikeStub(text)).toBe(false);
                    out[replica + " " + String(key)] = text;
                }
            }
            for await (const [key, text] of storage.journal.entries()) {
                const name = String(key);
                if (!name.startsWith("record|") && !name.startsWith("dropped|")) out[replica + " " + name] = String(text);
            }
            // A replica no synchronization has used yet holds no graph.
            const lookup = await db.loadIdentifierLookupForReplica(replica).catch(() => undefined);
            for (const [id, nodeKey] of lookup?.idToKey ?? []) out[replica + " value " + String(nodeKey)] = await storage.values.get(id);
        }
        return out;
    }));
}

/** What a device's published state covers, by author. @param {*} host */
function publishedCoverage(host) {
    const bytes = host.world.store.peek(skrynia.stateKey(host.world.install.root, host.device));
    return bytes === undefined ? undefined : skrynia.parseDeviceState(bytes).authors;
}

/** @param {*} host */
async function usage(host) {
    return await withDb(host, async (db) => db.storedBytesUsage());
}

/**
 * Make the live replica an older database version and publish it there, so that the
 * next migration is followed by a publish that encodes every segment again. The
 * other device is at the running version, so importing it fails, and only that.
 * @param {*} host
 */
async function publishAtOlderVersion(host) {
    await withDb(host, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
    await sync(host).catch((error) => { if (!isSyncMergeAggregateError(error)) throw error; });
}

/** @param {*} host */
async function holidayMigration(host) {
    await skryniaSync.withMaintenanceFetching(host.capabilities, async () => {
        const db = await getRootDatabase(host.capabilities);
        try {
            const migrated = await runMigration(host.capabilities, db, nodeDefs(host), async (storage) => {
                for await (const identifier of storage.listMaterializedNodes()) await storage.keep(identifier);
            }, makeIdentityJournalFormatCodec());
            await migrated.close();
        } catch (error) {
            await db.close().catch(() => undefined);
            throw error;
        }
    });
}

/** @param {*} host @param {string} target */
async function reset(host, target) {
    await skryniaSync.resetSkryniaNoLock(host.capabilities, {
        target, mergeOf: NO_MERGE_RULES,
        journalReset: (request) => resetJournalReceiverToSnapshot({ ...request, mergeOf: NO_MERGE_RULES }),
    });
}

/**
 * Two devices: entries, edits, syncs both ways, an identity migration on one, and a
 * reset of the other to it. When `dropping`, every run that may be dropped is dropped
 * after each step.
 * @param {boolean} dropping
 */
async function scenario(dropping) {
    const world = await makeSkryniaWorld();
    const a = await makeHost(world, "a", 1000);
    const b = await makeHost(world, "b", 2000);
    const counts = { ranges: 0, large: 0, fetchedAfterMigration: 0 };
    /** @param {Array<*>} hosts */
    const after = async (...hosts) => {
        if (!dropping) return;
        for (const host of hosts) {
            const before = await usage(host);
            let freed = 0;
            for (const { run, outcome } of await dropAll(host)) {
                if (outcome.status !== "dropped") continue;
                freed += 1;
                if (run.from === run.to) counts.large += 1;
                else counts.ranges += 1;
            }
            const now = await usage(host);
            expect(now.driftBytes).toBe(before.driftBytes);
            if (freed > 0) expect(now.storedBytes).toBeLessThan(before.storedBytes);
        }
    };
    await entries(a, names(0, 20, "s"));
    await withGraph(a, async (graph) => { await graph.pull("big", ["p"]); await graph.pull("big", ["q"]); });
    await entries(a, names(20, 25, "s"));
    await sync(a);
    await after(a);
    await entries(b, names(0, 5, "b"));
    await sync(b);
    await sync(a);
    await after(a, b);
    await edit(a, ["s3", "s4"]);
    await entries(a, names(30, 40, "s"));
    await sync(a);
    await sync(b);
    await after(a, b);
    await publishAtOlderVersion(a);
    await after(a);
    // The migration's whole-history scans and the publish after it, which encodes every
    // segment again, read the dropped ranges from the cache folder.
    const fetches = jest.spyOn(skrynia, "readCacheItem");
    await holidayMigration(a);
    await sync(a);
    counts.fetchedAfterMigration = fetches.mock.calls.length;
    fetches.mockRestore();
    await after(a);
    await reset(b, "a");
    await after(b);
    await sync(b);
    await sync(a);
    await after(a, b);
    return { hosts: [a, b], counts };
}

describe("Journal rows dropped to the cache folder", () => {
    test("a scenario dropping everything it may leaves every record, value and published byte as without drops", async () => {
        const plain = await scenario(false);
        const dropped = await scenario(true);
        expect(dropped.counts.ranges).toBeGreaterThan(0);
        expect(dropped.counts.large).toBeGreaterThan(0);
        expect(dropped.counts.fetchedAfterMigration).toBeGreaterThan(0);
        expect(plain.counts.fetchedAfterMigration).toBe(0);
        for (let i = 0; i < plain.hosts.length; i += 1) {
            expect(await localView(dropped.hosts[i])).toEqual(await localView(plain.hosts[i]));
            expect(publishedCoverage(dropped.hosts[i])).toEqual(publishedCoverage(plain.hosts[i]));
        }
        // The count subtracts exactly what each drop freed.
        for (const host of dropped.hosts) {
            const counted = await usage(host);
            await withDb(host, async (db) => { await db.browserStorage().recount(); });
            const recounted = await usage(host);
            expect(recounted.driftBytes).toBe(0);
            expect(counted.storedBytes).toBeGreaterThanOrEqual(recounted.storedBytes);
            expect(counted.storedBytes - recounted.storedBytes).toBeLessThanOrEqual(counted.driftBytes);
        }
    });

    test("tail rows, a writer's last range, unpublished rows and rows at another version are refused", async () => {
        const { host } = await sealedHost();
        const author = await withDb(host, async (db) => db.getFingerprint());
        const coverage = publishedCoverage(host)?.[author];
        const tail = coverage?.tail[0];
        expect(tail).toBeDefined();
        const inTail = await journalCache.dropJournalRange(host.capabilities, author, BigInt(tail.start), BigInt(tail.start));
        expect(inTail.reason).toContain("sealed segment");
        const end = BigInt(coverage.end);
        const atEnd = await journalCache.dropJournalRange(host.capabilities, author, end, end);
        expect(atEnd.status).toBe("refused");
        await entries(host, ["late"]);
        const unpublished = await journalCache.dropJournalRange(host.capabilities, author, end + BigInt(1), end + BigInt(1));
        expect(unpublished.status).toBe("refused");
        const [first] = await journalCache.journalDropCandidates(host.capabilities);
        expect(first).toBeDefined();
        await withDb(host, async (db) => { await db.getSchemaStorage().global.put("version", "1"); });
        const otherVersion = await journalCache.dropJournalRange(host.capabilities, first.author, first.from, first.to);
        expect(otherVersion.reason).toContain("database version");
        await withDb(host, async (db) => { await db.getSchemaStorage().global.put("version", db.getVersion()); });
        expect((await journalCache.dropJournalRange(host.capabilities, first.author, first.from, first.to)).status).toBe("dropped");
        const again = await journalCache.dropJournalRange(host.capabilities, first.author, first.from, first.to);
        expect(again.reason).toContain("dropped already");
        // The last range of a writer always stays: no candidate reaches its last row.
        const last = await withDb(host, async (db) => {
            const lengths = await journalStore.readRetainedLengths(journalStore.rangesOfJournal(db.getSchemaStorage().journal));
            if (lengths instanceof Error) throw lengths;
            return BigInt(journalSequenceToString(lengths.get(author)));
        });
        for (const run of await journalCache.journalDropCandidates(host.capabilities)) expect(run.to < last).toBe(true);
        const lastRow = await journalCache.dropJournalRange(host.capabilities, author, last, last);
        expect(lastRow.status).toBe("refused");
    });

    test("a replica at another version than the active one drops nothing, as after an interrupted cut-over", async () => {
        const { host } = await sealedHost();
        const [first] = await journalCache.journalDropCandidates(host.capabilities);
        expect(first).toBeDefined();
        // The replica a cut-over leaves holds the old data, at the old version.
        const inactiveRows = await withDb(host, async (db) => {
            await db.copyWholeReplica(db.currentReplicaName(), db.otherReplicaName());
            const keys = [];
            for await (const [key] of db.schemaStorageForReplica(db.otherReplicaName()).journal.entries()) keys.push(key);
            return keys.length;
        });
        expect(inactiveRows).toBeGreaterThan(0);
        // The active replica moved to a new version that is not published yet; the
        // inactive one is still at the published version, left behind by the cut-over.
        await withDb(host, async (db) => { await db.getSchemaStorage().global.put("version", "a-new-version"); });
        expect(await journalCache.journalDropCandidates(host.capabilities)).toEqual([]);
        const refused = await journalCache.dropJournalRange(host.capabilities, first.author, first.from, first.to);
        expect(refused.status).toBe("refused");
        await withDb(host, async (db) => { await db.getSchemaStorage().global.put("version", db.getVersion()); });
        expect((await journalCache.dropJournalRange(host.capabilities, first.author, first.from, first.to)).status).toBe("dropped");
    });

    test("readers refuse a dropped row outside a maintenance pass and read it inside one", async () => {
        const { host } = await sealedHost();
        const dropped = (await dropAll(host)).filter(({ outcome }) => outcome.status === "dropped");
        expect(dropped.length).toBeGreaterThan(0);
        const { run } = dropped[0];
        await withDb(host, async (db) => {
            const journal = db.getSchemaStorage().journal;
            const error = await journalStore.readRetainedRecord(journal, makeJournalAuthor(run.author), journalSequence(run.from))
                .catch((e) => e);
            expect(isMissingDataError(error)).toBe(true);
        });
        const record = await skryniaSync.withMaintenanceFetching(host.capabilities, async () => withDb(host, async (db) => {
            const journal = db.getSchemaStorage().journal;
            return await journalStore.readRetainedRecord(journal, makeJournalAuthor(run.author), journalSequence(run.from));
        }));
        expect(record).toBeDefined();
        expect(record instanceof Error).toBe(false);
    });

    test("a dropped head keeps a header stub, so a cold start fetches nothing; with none, a pass fetches its range", async () => {
        const { host } = await sealedHost();
        await dropAll(host);
        const stubs = await withDb(host, async (db) => {
            const found = [];
            for await (const [key, text] of db.getSchemaStorage().journal.entries()) {
                if (String(key).startsWith("record|") && journalStore.looksLikeStub(String(text))) found.push(String(key));
            }
            return found;
        });
        expect(stubs.length).toBeGreaterThan(0);
        expect(Object.keys(await coldRead(host)).length).toBeGreaterThan(0);
        // An ordinary commit after the drop needs no fetch either.
        await entries(host, ["after-drop"]);
        await withDb(host, async (db) => { await db._rawDel("!" + db.currentReplicaName() + "!!journal!" + stubs[0]); });
        expect(isMissingDataError(await coldRead(host).catch((e) => e))).toBe(true);
        await skryniaSync.withMaintenanceFetching(host.capabilities, async () => { await coldRead(host); });
        // The fallback logs the head as a bug and writes its header stub back, so the next cold read fetches nothing.
        expect(host.capabilities.logger.logError).toHaveBeenCalledWith(
            expect.objectContaining({ head: expect.any(String) }), expect.stringContaining("neither its row nor a header stub"));
        expect(Object.keys(await coldRead(host)).length).toBeGreaterThan(0);
    });

    test("a commit that names a head inside a dropped range writes its header stub in the same batch", async () => {
        const { host } = await sealedHost();
        await dropAll(host);
        const stub = await withDb(host, async (db) => {
            for await (const [key, text] of db.getSchemaStorage().journal.entries()) {
                if (String(key).startsWith("record|") && journalStore.looksLikeStub(String(text))) return String(key);
            }
            return undefined;
        });
        expect(stub).toBeDefined();
        const prefix = await withDb(host, async (db) => "!" + db.currentReplicaName() + "!!journal!");
        await withDb(host, async (db) => { await db._rawDel(prefix + stub); });
        // A full rewrite of the retained state names every head again.
        await skryniaSync.withMaintenanceFetching(host.capabilities, async () => { await rewriteRetainedState(host); });
        expect(await withDb(host, async (db) => db.getSchemaStorage().journal.get(stub))).toBeDefined();
        expect(Object.keys(await coldRead(host)).length).toBeGreaterThan(0);
    });

    test("an upload that fails before the batch, or a failed restore batch, loses nothing", async () => {
        const { world, host } = await sealedHost();
        const [run] = await journalCache.journalDropCandidates(host.capabilities);
        const before = await localView(host);
        const spy = jest.spyOn(journalRowsRaw, "writeJournalRows").mockRejectedValueOnce(new Error("crash"));
        await expect(journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to)).rejects.toThrow("crash");
        spy.mockRestore();
        expect(await localView(host)).toEqual(before);
        expect((await valueCache.cleanUpCacheFolder(host.capabilities)).deleted).toBeGreaterThan(0);
        const outcome = await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to);
        expect(outcome.status).toBe("dropped");
        expect(world.store.peek(skrynia.cacheObjectKey(world.install.root, host.device, outcome.sha256, undefined))).toBeDefined();
        expect(await localView(host)).toEqual(before);
        const failing = jest.spyOn(journalRowsRaw, "writeJournalRows").mockRejectedValueOnce(new Error("crash"));
        await expect(journalCache.fetchJournalRange(host.capabilities, run.author, run.from, run.to)).rejects.toThrow("crash");
        failing.mockRestore();
        expect(await localView(host)).toEqual(before);
        // Cleanup keeps the object a range stub names.
        await valueCache.cleanUpCacheFolder(host.capabilities);
        expect(await journalCache.fetchJournalRange(host.capabilities, run.author, run.from, run.to)).toBe("fetched");
        expect(await localView(host)).toEqual(before);
        const rows = await withDb(host, async (db) => {
            let stubbed = 0;
            for await (const [, text] of db.getSchemaStorage().journal.entries()) if (journalStore.looksLikeStub(String(text))) stubbed += 1;
            return stubbed;
        });
        expect(rows).toBe(0);
    });

    test("an upload whose outcome cannot be settled drops nothing; the next drop reuses what arrived", async () => {
        let fault = false;
        const { host } = await sealedHost({
            faults: ({ op, key }) => {
                if (!fault || key === undefined || !key.includes("/c/")) return undefined;
                if (op === "create") return "lose-reply-after-commit";
                if (op === "head") return "lose-reply-before-commit";
                return undefined;
            },
        });
        const [run] = await journalCache.journalDropCandidates(host.capabilities);
        const before = await localView(host);
        fault = true;
        const error = await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to).catch((e) => e);
        expect(skrynia.isCacheUnreachableError(error)).toBe(true);
        fault = false;
        expect(await localView(host)).toEqual(before);
        expect((await journalCache.dropJournalRange(host.capabilities, run.author, run.from, run.to)).status).toBe("dropped");
        expect(await localView(host)).toEqual(before);
    });

    test("a publish of a device with dropped rows publishes what it would without them", async () => {
        const { host } = await sealedHost();
        await dropAll(host);
        await entries(host, names(40, 60, "s"));
        await expect(sync(host)).resolves.toBeUndefined();
        const author = await withDb(host, async (db) => db.getFingerprint());
        const coverage = publishedCoverage(host)?.[author];
        for (const ref of [...coverage.sealed, ...coverage.tail]) {
            const bytes = host.world.store.peek(skrynia.objectKey(host.world.install.root, host.device, ref.sha));
            expect(skrynia.fromUtf8(bytes)).not.toContain("\"stub\":1");
        }
    });
});

/** @param {bigint} value */
function journalSequence(value) {
    const { makeJournalSequence } = require("../src/generators/incremental_graph/journal");
    return makeJournalSequence(value.toString());
}

/** The retained state of the live replica read cold, with no fetcher unless one is installed. @param {*} host */
async function coldRead(host) {
    return await withDb(host, async (db) => {
        const storage = db.getSchemaStorage();
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const state = await journalStore.readRetainedReplayState(storage.journal, {
            localWriter: makeJournalAuthor(db.getFingerprint()),
            currentInputKeysOfNode: (/** @type {string} */ key) => template(key) ?? [],
            mergeOf: NO_MERGE_RULES,
        });
        if (state === undefined || state instanceof Error) throw state ?? new Error("no retained state");
        return Object.fromEntries(state.heads);
    });
}

/** Write the whole retained state of the live replica again, as a rebuild does. @param {*} host */
async function rewriteRetainedState(host) {
    await withDb(host, async (db) => {
        const storage = db.getSchemaStorage();
        const template = makeCurrentInputKeysOfNode(parseGraphScheme(await storage.global.get(GRAPH_SCHEME_KEY)));
        const state = await journalStore.readRetainedReplayState(storage.journal, {
            localWriter: makeJournalAuthor(db.getFingerprint()),
            currentInputKeysOfNode: (/** @type {string} */ key) => template(key) ?? [],
            mergeOf: NO_MERGE_RULES,
        });
        if (state === undefined || state instanceof Error) throw state ?? new Error("no retained state");
        state.persistAffected = undefined;
        state.shardDigests = undefined;
        state.shardAccumulator = undefined;
        const operations = [];
        const failure = await journalStore.appendRetainedStateOp(storage.journal, operations, state);
        if (failure !== undefined) throw failure;
        await storage.batch(operations);
    });
}
