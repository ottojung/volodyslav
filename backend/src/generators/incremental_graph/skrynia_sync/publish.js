/**
 * Publishing the local committed Journal view into this device's folder
 * (`docs/specs/skrynia-journal-sync.md` §Publish).
 *
 * The local phase decides exactly what to publish from one committed cut and writes it
 * to the local outbox; the network phase uploads the outbox's objects with `create`,
 * then swaps the state with one compare-and-swap `modify`. An interrupted publish
 * resumes from its outbox with the same state. A lost acknowledgement is settled by
 * reading the state, never by repeating the swap blindly.
 */

const skrynia = require('../../../skrynia');
const { fetchedRecordTexts, readCommittedCut, localRecordText, localRecordTexts, unchangedDroppedRun } = require('./local_cut');
const {
    FolderTakenError, LocalRollbackError, PublishRegressError, StoreRegressError, WriterMismatchError,
} = require('./errors');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {import('../../../skrynia').AuthorLayout} AuthorLayout */
/** @typedef {import('../../../skrynia').OutboxRecord} OutboxRecord */

/** How long a replaced object stays before garbage collection may delete it (decision D15). */
const COLLECT_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @typedef {object} PublishContext
 * @property {GrantClient} client
 * @property {TransportSettings} settings
 * @property {LocalStore} store
 * @property {() => number} nowMillis
 * @property {() => Promise<void>} mediaReady - Resolves once every queued media file of
 *   this device has its manifest in the store (decision D9).
 */

/**
 * @typedef {object} PublishResult
 * @property {boolean} published - Whether a new state was swapped in.
 * @property {number} counter - The confirmed state's counter (0 when none exists).
 */

/**
 * @param {Uint8Array} bytes
 * @returns {DeviceState}
 */
function parseState(bytes) {
    return skrynia.parseDeviceState(bytes);
}

/**
 * Settle the swap of `outbox` after a refusal or an unknown outcome.
 * @param {PublishContext} context
 * @param {OutboxRecord} outbox
 * @param {{ sha: string, counter: number } | undefined} previous
 * @returns {Promise<'committed' | 'retry'>}
 */
async function settleSwap(context, outbox, previous) {
    const key = skrynia.stateKey(context.settings.root, context.settings.device);
    /** @type {{ sha: string, counter: number } | undefined} */
    let current;
    try {
        const { value } = await context.client.get(key);
        current = { sha: skrynia.sha256Hex(value), counter: parseState(value).counter };
    } catch (error) {
        if (!skrynia.isRefusal(error, 'object_not_found')) throw error;
        current = undefined;
    }
    if (current !== undefined && current.sha === outbox.sha) return 'committed';
    if (current === undefined && previous === undefined) return 'retry';
    if (current !== undefined && previous !== undefined && current.sha === previous.sha) return 'retry';
    if (previous !== undefined && (current === undefined || current.counter < previous.counter)) {
        throw new StoreRegressError(current?.counter ?? 0, previous.counter);
    }
    throw new FolderTakenError(context.settings.device.name);
}

/**
 * The network phase: upload what the outbox names, then swap the state. Objects go one
 * at a time and each is marked uploaded after its create, so of an outbox an
 * interrupted publish left (`resumed`), only the first object still named can be stored
 * already: that one is looked up before it is sent (the test round of Dec 28 saw a
 * retry after a crash send a stored segment again).
 * @param {PublishContext} context
 * @param {OutboxRecord} initial
 * @param {boolean} [resumed]
 * @returns {Promise<number>} - The confirmed counter.
 */
async function finishOutbox(context, initial, resumed = false) {
    const { client, settings, store } = context;
    await context.mediaReady();
    let outbox = initial;
    let lookFirst = resumed;
    for (const sha of [...outbox.objects]) {
        const bytes = await store.readOutboxObject(sha);
        if (bytes === undefined) throw new Error('the publish outbox lost object ' + sha);
        await skrynia.createImmutable(client, settings.tokens.own, skrynia.objectKey(settings.root, settings.device, sha), bytes, lookFirst);
        lookFirst = false;
        outbox = await store.markUploaded(outbox, sha);
    }
    const published = await store.readPublished();
    const previous = published === undefined ? undefined : { sha: published.sha, counter: published.counter };
    const key = skrynia.stateKey(settings.root, settings.device);
    const stateBytes = skrynia.utf8(outbox.stateText);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            if (previous === undefined) await client.create(settings.tokens.own, key, stateBytes);
            else await client.modify(settings.tokens.own, key, stateBytes, previous.sha);
            break;
        } catch (error) {
            const settled = skrynia.isGrantUnknownOutcomeError(error) ||
                skrynia.isRefusal(error, 'content_mismatch') || skrynia.isRefusal(error, 'object_exists') ||
                skrynia.isRefusal(error, 'object_not_found');
            if (!settled) throw error;
            if (await settleSwap(context, outbox, previous) === 'committed') break;
            if (attempt === 4) throw error;
        }
    }
    const counter = parseState(stateBytes).counter;
    const since = String(context.nowMillis());
    await store.confirmOutbox(outbox, counter, outbox.replaced.map((sha) => ({ sha, since })));
    await collectGarbage(context, outbox);
    return counter;
}

/**
 * Delete this device's replaced objects older than the grace period that the current
 * state no longer names. Runs only after a confirmed swap, never beside one.
 * @param {PublishContext} context
 * @param {OutboxRecord} outbox - The now confirmed state.
 */
async function collectGarbage(context, outbox) {
    const named = new Set(Object.values(outbox.layouts).flatMap((l) => skrynia.namesOf(l)));
    for (const candidate of await context.store.readCollectable()) {
        if (named.has(candidate.sha)) {
            await context.store.forgetCollectable(candidate.sha);
            continue;
        }
        if (context.nowMillis() - Number(candidate.since) < COLLECT_AFTER_MS) continue;
        const key = skrynia.objectKey(context.settings.root, context.settings.device, candidate.sha);
        try {
            await context.client.delete(context.settings.tokens.own, key, candidate.sha);
        } catch (error) {
            if (!skrynia.isRefusal(error, 'object_not_found')) throw error;
        }
        await context.store.forgetCollectable(candidate.sha);
    }
}

/**
 * Check the local cut against the last confirmed state (publish steps 2 and 3).
 * @param {RootDatabase} rootDatabase
 * @param {DeviceState} previous
 * @param {import('./local_cut').CommittedCut} cut
 */
async function checkAgainstPrevious(rootDatabase, previous, cut) {
    if (previous.fingerprint !== cut.fingerprint) {
        throw new WriterMismatchError(previous.device, previous.fingerprint, cut.fingerprint);
    }
    for (const [author, coverage] of Object.entries(previous.authors)) {
        const local = cut.frontier.get(author) ?? BigInt(0);
        if (local < BigInt(coverage.end)) {
            throw new PublishRegressError(author, coverage.end, local.toString());
        }
        const text = await localRecordText(rootDatabase, author, BigInt(coverage.end));
        if (text === undefined || skrynia.sha256Hex(skrynia.utf8(text)) !== coverage.endSha) {
            throw new LocalRollbackError(author, coverage.end);
        }
    }
}

/**
 * @param {DeviceState | undefined} previous
 * @param {import('./local_cut').CommittedCut} cut
 * @returns {boolean}
 */
function nothingNew(previous, cut) {
    if (previous === undefined) return false;
    if (previous.databaseVersion !== cut.databaseVersion || previous.graphScheme !== cut.graphScheme ||
        previous.writerState !== cut.writerStateText || previous.lastNodeIndex !== cut.lastNodeIndex) {
        return false;
    }
    if (Object.keys(previous.authors).length !== cut.frontier.size) return false;
    for (const [author, end] of cut.frontier) {
        if (previous.authors[author]?.end !== end.toString()) return false;
    }
    return true;
}

/**
 * The local phase: decide the next state and write it to the outbox.
 * The caller holds the engine's lock, so the cut it reads is committed and stable.
 * @param {RootDatabase} rootDatabase
 * @param {PublishContext} context
 * @returns {Promise<OutboxRecord | undefined>} - `undefined` when there is nothing new.
 */
async function planPublish(rootDatabase, context) {
    const { settings, store } = context;
    const published = await store.readPublished();
    const previous = published === undefined ? undefined : parseState(skrynia.utf8(published.stateText));
    const cut = await readCommittedCut(rootDatabase);
    if (previous !== undefined) await checkAgainstPrevious(rootDatabase, previous, cut);
    if (nothingNew(previous, cut)) return undefined;
    /** @type {Record<string, AuthorLayout>} */
    const layouts = {};
    /** @type {Record<string, import('../../../skrynia').AuthorCoverage>} */
    const authors = {};
    /** @type {Map<string, Uint8Array>} */
    const objects = new Map();
    const migrated = previous !== undefined && previous.databaseVersion !== cut.databaseVersion;
    // An object the confirmed state already names is on vau.place: it is not uploaded
    // again, and neither is a big record's manifest or chunk inside one of its segments
    // or of a record it covers (`isPublishedObject`).
    const before = new Set(Object.values(published?.layouts ?? {}).flatMap((l) => skrynia.namesOf(l)));
    for (const [author, end] of [...cut.frontier].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        const texts = localRecordTexts(rootDatabase, author);
        let layout = published?.layouts[author];
        const previousEnd = BigInt(previous?.authors[author]?.end ?? '0');
        if (layout !== undefined && migrated) {
            // After a migration every segment is encoded again, except one covering a
            // dropped row, which is kept as it was published (`unchangedDroppedRun`). A
            // record there may have new bytes, so only a segment the state names vouches
            // for its big records' objects.
            const again = await skrynia.reencodeLayout(author, layout, texts, unchangedDroppedRun(rootDatabase, author),
                fetchedRecordTexts(rootDatabase, author));
            for (const o of again.objects) if (!skrynia.isPublishedObject(o, before, BigInt(0))) objects.set(o.sha, o.bytes);
            layout = again.layout;
        }
        const extended = await skrynia.extendLayout(author, layout, previousEnd, end, texts);
        for (const o of extended.objects) if (!skrynia.isPublishedObject(o, before, previousEnd)) objects.set(o.sha, o.bytes);
        layouts[author] = extended.layout;
        const endText = await localRecordText(rootDatabase, author, end);
        if (endText === undefined) throw new LocalRollbackError(author, end.toString());
        authors[author] = skrynia.coverageOf(extended.layout, end.toString(), skrynia.sha256Hex(skrynia.utf8(endText)));
    }
    const next = skrynia.serializeDeviceState({
        format: skrynia.STATE_FORMAT,
        device: settings.device.name,
        counter: (published?.counter ?? 0) + 1,
        previous: published?.sha ?? null,
        fingerprint: cut.fingerprint,
        databaseVersion: cut.databaseVersion,
        graphScheme: cut.graphScheme,
        writerState: cut.writerStateText,
        lastNodeIndex: cut.lastNodeIndex,
        authors,
    });
    const after = new Set(Object.values(layouts).flatMap((l) => skrynia.namesOf(l)));
    /** @type {OutboxRecord} */
    const outbox = {
        stateText: skrynia.fromUtf8(next),
        sha: skrynia.sha256Hex(next),
        objects: [...objects.keys()],
        layouts,
        replaced: [...before].filter((sha) => !after.has(sha)),
    };
    await store.writeOutbox(outbox, [...objects].map(([sha, bytes]) => ({ sha, bytes })));
    return outbox;
}

/**
 * Publish: finish any interrupted publish, then publish the current committed cut.
 * @param {RootDatabase} rootDatabase
 * @param {PublishContext} context
 * @returns {Promise<PublishResult>}
 */
async function publishLocalJournal(rootDatabase, context) {
    const pending = await context.store.readOutbox();
    if (pending !== undefined) await finishOutbox(context, pending, true);
    const outbox = await planPublish(rootDatabase, context);
    if (outbox === undefined) {
        const published = await context.store.readPublished();
        return { published: pending !== undefined, counter: published?.counter ?? 0 };
    }
    return { published: true, counter: await finishOutbox(context, outbox) };
}

module.exports = {
    publishLocalJournal,
};
