/**
 * Deleting cache objects no stub names any more
 * (`docs/specs/skrynia-local-storage-limit.md`, "Cleaning up", "Cache objects").
 *
 * Under the exclusive lock, the set of items in use is built from every value stub of
 * both replicas and the synchronization staging namespace, whether its blob is stored
 * locally or dropped, from every Journal range stub of both replicas, and from the items
 * pinned in memory (an upload set among them).
 * The folder is then listed with no lock held, and every key whose item is not in use
 * is deleted with the hash `head` reports, so a damaged object is deleted too. An item
 * pinned while the cleanup runs is kept as well. A cleanup that stops halfway leaves
 * garbage for the next one, never a missing object.
 *
 * A stub row that starts like a stub and does not parse as one, of a value or of a
 * Journal range, may name any object, so while the scan finds one the cleanup deletes
 * nothing and logs the rows as a bug: the object such a row names may be the last copy
 * of its bytes. A value row that still shows a whole hash after the stub prefix names
 * that object, which is kept, and every other delete goes on, but only when a blob of
 * that hash is stored locally or listed in the folder: a hash that is neither may be
 * the row's damage, and the object it named would go, so it stops every delete too.
 */

const skrynia = require('../../../skrynia');
const { withJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess } = require('../browser_storage');
const { isCacheItemPinned, pinnedCacheItems } = require('./pins');
const { isRangeStub, parseJournalStub } = require('../journal_store');

/** @typedef {import('./drop_fetch').ValueCacheCapabilities} ValueCacheCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */

/**
 * @typedef {object} CacheCleanup
 * @property {number} kept - Keys whose item is in use.
 * @property {number} deleted - Keys deleted, or found already gone.
 * @property {number} changed - Keys whose bytes changed between `head` and `delete`, left for the next cleanup.
 */

/**
 * Delete the objects of this browser's cache folder that no stub names and no pin holds.
 * A browser with no cache folder, or a Node database, deletes nothing.
 * @param {ValueCacheCapabilities} capabilities
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened.
 * @param {import('../skrynia_sync').JoinedTransport} [transport] - A transport the caller keeps open; by default one is opened.
 * @returns {Promise<CacheCleanup>}
 */
async function cleanUpCacheFolder(capabilities, access = liveDatabaseAccess(capabilities), transport = undefined) {
    /** @type {CacheCleanup} */
    const result = { kept: 0, deleted: 0, changed: 0 };
    if (capabilities.levelDatabase.databaseKind !== 'browser') return result;
    return await withJoinedTransport(capabilities, transport, async ({ settings, client }) => {
        if (settings.cache === undefined) return result;
        const named = await access(async (db) => {
            const storage = db.browserStorage();
            if (storage === undefined) return undefined;
            /** @type {Array<string>} */
            const damaged = [];
            /** @type {Array<string>} */
            const shown = [];
            // A damaged value row that still shows a whole hash keeps that one object;
            // one that shows none may name any object, so it stops every delete.
            const items = await storage.namedValueBlobs((rawKey, sha256) => {
                if (sha256 === undefined) damaged.push(rawKey);
                else shown.push(sha256);
            });
            for (const sha256 of shown) if (!items.has(sha256)) items.set(sha256, 0);
            const stored = storage.storedBlobs();
            for await (const row of storage.rangeStubRows()) {
                const stub = parseJournalStub(row.text);
                if (isRangeStub(stub)) items.set(stub.sha256, stub.bytes);
                else damaged.push(row.replica + ' ' + row.key);
            }
            return { items, damaged, shown, stored };
        });
        // With no database to read the stubs from, which objects are in use is unknown:
        // delete nothing, rather than every object.
        if (named === undefined) return result;
        if (named.damaged.length > 0) {
            capabilities.logger.logError(
                { rows: named.damaged },
                'Stub rows do not parse; no cache object is deleted until they are mended (a bug)'
            );
            return result;
        }
        const inUse = new Set([...named.items.keys(), ...pinnedCacheItems()]);
        const folder = skrynia.makeCacheFolder(client, { root: settings.root, device: settings.device, token: settings.cache.token });
        const listing = await folder.list();
        const listed = new Set(listing.map((object) => object.sha256));
        const unknown = named.shown.filter((sha256) => !named.stored.has(sha256) && !listed.has(sha256));
        if (unknown.length > 0) {
            capabilities.logger.logError(
                { hashes: unknown },
                'Damaged value rows show hashes no blob has; no cache object is deleted until they are mended (a bug)'
            );
            return result;
        }
        for (const { key, sha256 } of listing) {
            if (sha256 !== undefined && (inUse.has(sha256) || isCacheItemPinned(sha256))) {
                result.kept += 1;
                continue;
            }
            const outcome = await folder.remove(key);
            if (outcome === 'changed') result.changed += 1;
            else result.deleted += 1;
        }
        return result;
    });
}

module.exports = {
    cleanUpCacheFolder,
};
