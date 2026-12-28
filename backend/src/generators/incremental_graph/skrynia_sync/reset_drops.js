/**
 * Values a browser had dropped stay dropped through a reset
 * (`docs/specs/skrynia-local-storage-limit.md`, "Migrations, rebuild and reset", "Reset").
 *
 * A reset writes the target's projection, every value of it whole, so a value this
 * browser had dropped is stored locally again, and the next drop pass would upload it
 * once more. So before it writes, the reset notes which node had which value dropped,
 * and after its last publish it drops again every value it wrote back whose rows all
 * belong to nodes that had those very bytes dropped before: the same node with the same
 * bytes was droppable then (no merge rule, no entry save reads it) and is now synced
 * again, as that publish just confirmed. The cache folder is asked for the bytes first
 * (`CacheFolder.put` sends nothing when it holds them already, and uploads them if it
 * lost them), and only then the local row is deleted, as the drop step deletes it,
 * under the exclusive lock the reset holds. A value whose upload fails stays local, for
 * the next drop pass; nothing else of the reset depends on this.
 *
 * A reset that fails before it moves the replica pointer (no connection, a crash of a
 * write) has written such values back too, into the inactive replica, which leaves the
 * receiver as it was but for them. Their local rows are deleted again at once, with no
 * request: that is the state before the attempt, whose cache folder held them as much
 * as it does now. Otherwise the next attempt would find them stored and keep them.
 */

const skrynia = require('../../../skrynia');

/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/value_blob_rows').BlobNamingRow} BlobNamingRow */
/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../logger').Logger} Logger */

/**
 * Which node had which value dropped: `<node key>\n<hash>` for every row of a replica
 * naming a blob that is not stored locally.
 * @typedef {Set<string>} DroppedValues
 */

/**
 * The node keys of a replica's rows, loaded once per replica.
 * @param {RootDatabase} database
 * @returns {(row: BlobNamingRow) => Promise<string | undefined>}
 */
function nodeKeysOf(database) {
    /** @type {Map<string, Map<string, string>>} */
    const maps = new Map();
    return async (row) => {
        if (row.namespace === 'sync_staging') return undefined;
        let map = maps.get(row.namespace);
        if (map === undefined) {
            map = new Map();
            for (const [identifier, nodeKey] of (await database.loadIdentifierLookupForReplica(row.namespace)).idToKey) {
                map.set(String(identifier), String(nodeKey));
            }
            maps.set(row.namespace, map);
        }
        return map.get(row.identifier);
    };
}

/**
 * The values a browser database has dropped now, by node. A Node database has none.
 * @param {RootDatabase} database
 * @returns {Promise<DroppedValues>}
 */
async function droppedValuesOf(database) {
    /** @type {DroppedValues} */
    const dropped = new Set();
    const storage = database.browserStorage();
    if (storage === undefined) return dropped;
    const stored = storage.storedBlobs();
    const nodeKeyOf = nodeKeysOf(database);
    for (const [sha256, rows] of await storage.valueRowsByBlob()) {
        if (stored.has(sha256)) continue;
        for (const row of rows) {
            const nodeKey = await nodeKeyOf(row);
            if (nodeKey !== undefined) dropped.add(nodeKey + '\n' + sha256);
        }
    }
    return dropped;
}

/**
 * The values stored now that `before` had dropped for the very nodes that name them
 * now, each with its stored bytes, checked against its hash.
 * @param {RootDatabase} database
 * @param {DroppedValues} before
 * @returns {Promise<Array<{ sha256: string, bytes: Uint8Array }>>}
 */
async function writtenBack(database, before) {
    const storage = database.browserStorage();
    if (storage === undefined || before.size === 0) return [];
    const hashes = new Set([...before].map((entry) => entry.slice(entry.indexOf('\n') + 1)));
    const stored = storage.storedBlobs();
    const nodeKeyOf = nodeKeysOf(database);
    /** @type {Array<{ sha256: string, bytes: Uint8Array }>} */
    const back = [];
    for (const [sha256, rows] of await storage.valueRowsByBlob()) {
        if (!hashes.has(sha256) || !stored.has(sha256)) continue;
        let same = rows.length > 0;
        for (const row of rows) {
            const nodeKey = await nodeKeyOf(row);
            if (nodeKey === undefined || !before.has(nodeKey + '\n' + sha256)) same = false;
        }
        const text = same ? await storage.readLocalBlob(sha256) : undefined;
        if (text === undefined) continue;
        const bytes = skrynia.utf8(text);
        if (skrynia.sha256Hex(bytes) === sha256) back.push({ sha256, bytes });
    }
    return back;
}

/**
 * Drop again the values the reset wrote back that `before` had dropped for the very
 * nodes that name them now (see the header). The caller holds the exclusive lock and
 * has published the reset.
 * @param {{ logger: Logger }} capabilities
 * @param {RootDatabase} database
 * @param {DroppedValues} before
 * @param {{ client: GrantClient, settings: TransportSettings }} transport
 * @returns {Promise<number>} - How many values were dropped again.
 */
async function dropAgainAfterReset(capabilities, database, before, { client, settings }) {
    const storage = database.browserStorage();
    const cache = settings.cache;
    if (storage === undefined || cache === undefined) return 0;
    const folder = skrynia.makeCacheFolder(client, { root: settings.root, device: settings.device, token: cache.token });
    let dropped = 0;
    for (const { sha256, bytes } of await writtenBack(database, before)) {
        try {
            await folder.put(bytes);
        } catch (error) {
            capabilities.logger.logWarning({ sha256, error }, 'Could not confirm a value in the cache folder after a reset; it stays local for the next drop pass');
            break;
        }
        if (!await storage.deleteLocalBlob(sha256)) break;
        dropped += 1;
    }
    if (dropped > 0) capabilities.logger.logInfo({ dropped }, 'Dropped again the values a reset wrote back');
    return dropped;
}

/**
 * After a reset that failed before it moved the replica pointer, delete again the
 * local rows of the values it wrote back that `before` had dropped (see the header),
 * with no request. It never throws: a failure here is logged, and the reset's own
 * error is what the caller reports.
 * @param {{ logger: Logger }} capabilities
 * @param {RootDatabase} database
 * @param {DroppedValues} before
 * @returns {Promise<void>}
 */
async function dropAgainAfterFailedReset(capabilities, database, before) {
    try {
        const storage = database.browserStorage();
        if (storage === undefined) return;
        let dropped = 0;
        for (const { sha256 } of await writtenBack(database, before)) {
            if (!await storage.deleteLocalBlob(sha256)) break;
            dropped += 1;
        }
        if (dropped > 0) capabilities.logger.logInfo({ dropped }, 'Dropped again the values a failed reset wrote back');
    } catch (error) {
        capabilities.logger.logWarning({ error }, 'Could not drop again the values a failed reset wrote back; the next drop pass does');
    }
}

module.exports = {
    dropAgainAfterFailedReset,
    dropAgainAfterReset,
    droppedValuesOf,
};
