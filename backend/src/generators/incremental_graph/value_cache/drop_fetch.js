/**
 * Dropping a large value of a browser database to its cache folder, and fetching it
 * back (`docs/specs/skrynia-local-storage-limit.md`, "Dropping: upload first, then
 * drop", "Fetching without holding the graph lock", "When things go wrong").
 *
 * A value row of 4 KiB or more is a stub naming a row of the shared `blobs` table.
 * Dropping the value deletes that one blob row; the stub stays as it is, and a read of
 * it throws `MissingDataError` with the blob's hash. Nothing else marks the drop: a
 * blob is dropped exactly when a stub names it and its row is absent
 * (`database/value_blob_rows.js`).
 *
 * `dropBlob` reads and checks under the exclusive lock, uploads with no lock held, and
 * deletes under the exclusive lock in one batch after checking again, so the blob row
 * is deleted only once its exact bytes are confirmed in the cache folder. `fetchBlob`
 * reads the item from the cache folder by its hash, checks it, and writes the blob row
 * back; a missing or damaged object is rebuilt from the value's record instead.
 */

const skrynia = require('../../../skrynia');
const { heldStore, makeCacheItemFetcher, openJoinedTransport, withJoinedTransport } = require('../skrynia_sync');
const { liveDatabaseAccess, openDatabaseAccess } = require('../browser_storage');
const { accessTimes } = require('../database');
const { blobDropRefusal } = require('./synced');
const { makeBlobIndex } = require('./blob_index');
const { pinCacheItem } = require('./pins');
const {
    CacheItemLostError, forgetLostItem, isCacheItemLostError, rebuildBlobFromSources, recordSourcesOf, rememberLostItem,
} = require('./recovery');

/** @typedef {import('../browser_storage').BrowserStorageCapabilities & import('../skrynia_sync/transport').TransportCapabilities & { datetime: import('../../../datetime').Datetime }} ValueCacheCapabilities */
/** @typedef {import('../browser_storage').ExclusiveDatabase} ExclusiveDatabase */
/** @typedef {import('../database/root_database').RootDatabase} RootDatabase */
/** @typedef {import('../database/stored_bytes_open').BrowserStorage} BrowserStorage */
/** @typedef {import('./synced').KeptLocal} KeptLocal */
/** @typedef {import('../../../skrynia').DeviceState} DeviceState */
/** @typedef {import('../skrynia_sync').JoinedTransport} JoinedTransport */
/** @typedef {import('./blob_index').BlobIndex} BlobIndex */

/**
 * What the steps of one drop pass share: the transport it opened once, and what it has
 * read of the value rows.
 * @typedef {object} DropShared
 * @property {JoinedTransport} transport
 * @property {BlobIndex} index
 */

/**
 * - `dropped`: the bytes are in the cache folder and the blob row is deleted;
 * - `refused`: the value may not be dropped (not a browser database, no cache folder,
 *   not synced, not stored locally, or changed while it was uploaded); nothing local
 *   changed, and an uploaded object is garbage for the cache cleanup.
 * @typedef {{ status: 'dropped' } | { status: 'refused', reason: string }} DropOutcome
 */

/**
 * - `present`: the blob row was stored already;
 * - `fetched`: read from the cache folder and written back;
 * - `rebuilt`: its cache object was missing or damaged, and it was rebuilt from the
 *   value's record and written back;
 * - `unnamed`: no stub of the live browser database names it, so nothing is brought back.
 * @typedef {'present' | 'fetched' | 'rebuilt' | 'unnamed'} FetchOutcome
 */

/**
 * @param {string} reason
 * @returns {DropOutcome}
 */
function refused(reason) {
    return { status: 'refused', reason };
}

/** @type {DropOutcome} */
const DROPPED = Object.freeze({ status: 'dropped' });

/**
 * Why no value is dropped while a `values` row starts like a stub, does not parse as
 * one and shows no hash: that row may name any blob, even this one, so deleting its
 * bytes could lose them.
 */
const DAMAGED_ROWS_REFUSAL = 'a values row looks like a stub and is none, so no value is dropped until it is mended (a bug)';

/** Why a value a damaged stub row still names by its hash is not dropped. */
const DAMAGED_ROW_NAMES_IT = 'a damaged values row names it, so it stays until that row is mended (a bug)';

/**
 * Run a procedure on a browser database and its storage under the exclusive ("holiday")
 * lock, or answer `undefined` when there is no such database.
 * @typedef {<T>(procedure: (db: RootDatabase, storage: BrowserStorage) => Promise<T>) => Promise<T | undefined>} ExclusiveAccess
 */

/**
 * @param {ExclusiveDatabase} access
 * @returns {ExclusiveAccess}
 */
function withStorage(access) {
    return async (procedure) => await access(async (db) => {
        const storage = db.browserStorage();
        return storage === undefined ? undefined : await procedure(db, storage);
    });
}

/**
 * The text of the blob and why it may not be dropped, read under the exclusive lock.
 * @param {RootDatabase} db
 * @param {BrowserStorage} storage
 * @param {string} sha256
 * @param {DeviceState | undefined} published
 * @param {KeptLocal} keptLocal
 * @param {BlobIndex} index
 * @returns {Promise<{ text: string } | { refusal: string }>}
 */
async function checkDroppable(db, storage, sha256, published, keptLocal, index) {
    if (storage.deletesStopped()) return { refusal: DAMAGED_ROWS_REFUSAL };
    if (storage.namedByDamagedRow(sha256)) return { refusal: DAMAGED_ROW_NAMES_IT };
    const text = await storage.readLocalBlob(sha256);
    if (text === undefined) return { refusal: 'its bytes are not stored locally' };
    if (skrynia.sha256Hex(skrynia.utf8(text)) !== sha256) return { refusal: 'its stored bytes do not hash to its name' };
    const rows = await index.rowsNaming(db, storage, sha256);
    const refusal = await blobDropRefusal(db, rows, published, keptLocal, (replica) => index.idToKey(db, storage, replica), async () => text);
    return refusal === undefined ? { text } : { refusal };
}

/**
 * Drop the value blob of hash `sha256`: upload its exact bytes to this browser's cache
 * folder, then delete its blob row. Throws when the upload cannot be settled
 * (`CacheUnreachableError`), the folder is full (`CacheFolderFullError`) or holds other
 * bytes under the name that could not be replaced (`CacheUploadError`); the blob row is
 * then still stored.
 * @param {ValueCacheCapabilities} capabilities
 * @param {string} sha256
 * @param {KeptLocal} keptLocal - Which values stay on this device: those of merge nodes, and
 *   those an entry save reads (`keptLocalOf`).
 * @param {ExclusiveDatabase} [access] - How the database is reached; by default the live one is opened at each step.
 * @param {DropShared} [shared] - What a drop pass shares between its steps; by default
 *   the transport is opened and the value rows are read for this drop alone.
 * @returns {Promise<DropOutcome>}
 */
async function dropBlob(capabilities, sha256, keptLocal, access = liveDatabaseAccess(capabilities), shared = undefined) {
    const exclusive = withStorage(access);
    if (capabilities.levelDatabase.databaseKind !== 'browser') return refused('this is not a browser database');
    const index = shared?.index ?? makeBlobIndex();
    return await withJoinedTransport(capabilities, shared?.transport, async ({ store, settings, client }) => {
        const cache = settings.cache;
        if (cache === undefined) return refused('this browser has no cache folder yet');
        const publishedNow = async () => {
            const record = await store.readPublished();
            return record === undefined ? undefined : skrynia.parseDeviceState(skrynia.utf8(record.stateText));
        };
        const published = await publishedNow();
        const picked = await exclusive(async (db, storage) => {
            const checked = await checkDroppable(db, storage, sha256, published, keptLocal, index);
            if ('refusal' in checked && checked.refusal === DAMAGED_ROWS_REFUSAL) {
                capabilities.logger.logError({ sha256, rows: storage.damagedStubRows() }, 'Values rows look like stubs but are none; no value is dropped until they are mended (a bug)');
            }
            return checked;
        });
        if (picked === undefined) return refused('there is no live browser database');
        if ('refusal' in picked) return refused(picked.refusal);
        const release = pinCacheItem(sha256);
        try {
            const folder = skrynia.makeCacheFolder(client, { root: settings.root, device: settings.device, token: cache.token });
            await folder.put(skrynia.utf8(picked.text));
            const outcome = await exclusive(async (db, storage) => {
                // The published state is read again: a synchronization may have moved it
                // while the upload ran with no lock held.
                const again = await checkDroppable(db, storage, sha256, await publishedNow(), keptLocal, index);
                if ('refusal' in again) return refused('it changed while it was uploaded: ' + again.refusal);
                if (again.text !== picked.text) return refused('it changed while it was uploaded');
                return await storage.deleteLocalBlob(sha256) ? DROPPED : refused(DAMAGED_ROWS_REFUSAL);
            });
            return outcome ?? refused('there is no live browser database');
        } finally {
            release();
        }
    });
}

/**
 * Bring the value blob of hash `sha256` back: read it from this browser's cache folder,
 * check it against its hash and size, and write its blob row back. A missing or damaged
 * object is rebuilt from the value's record, read locally or, when its row is dropped
 * too, from its range; when that fails too, the item is remembered as lost and
 * `CacheItemLostError` says so. A read error of the cache folder
 * itself (offline) passes through.
 * @param {ValueCacheCapabilities} capabilities
 * @param {string} sha256
 * @returns {Promise<FetchOutcome>}
 */
async function fetchBlob(capabilities, sha256) {
    return await fetchBlobWith(capabilities, sha256, withStorage(liveDatabaseAccess(capabilities)));
}

/**
 * `fetchBlob` into a root database that is already open, such as the one a graph runs
 * on. The caller holds no graph lock: the blob row is written under the exclusive lock.
 * @param {ValueCacheCapabilities} capabilities
 * @param {RootDatabase} database
 * @param {string} sha256
 * @param {number} [bytes] - The blob's size, as the stub that named it said; without it every value row is scanned for one.
 * @returns {Promise<FetchOutcome>}
 */
async function fetchBlobInto(capabilities, database, sha256, bytes = undefined) {
    return await fetchBlobWith(capabilities, sha256, withStorage(openDatabaseAccess(capabilities, database)), bytes);
}

/**
 * @param {ValueCacheCapabilities} capabilities
 * @param {string} sha256
 * @param {ExclusiveAccess} exclusive
 * @param {number} [bytes] - The blob's size when known; else the rows naming it are scanned for it.
 * @returns {Promise<FetchOutcome>}
 */
async function fetchBlobWith(capabilities, sha256, exclusive, bytes = undefined) {
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        const local = await exclusive(async (_db, storage) => {
            if (await storage.readLocalBlob(sha256) !== undefined) return { present: true, size: 0 };
            // A value replaced since its stub was read took the blob's last name away: nothing to fetch.
            if (!storage.blobIsNamed(sha256)) return undefined;
            if (bytes !== undefined) return { present: false, size: bytes };
            const rows = await storage.valueRowsNamingBlob(sha256);
            const size = rows[0]?.stub.bytes;
            return size === undefined ? undefined : { present: false, size };
        });
        if (local === undefined) return 'unnamed';
        if (local.present) return 'present';
        /** @type {FetchOutcome} */
        let outcome = 'fetched';
        /** @type {string | undefined} */
        let text;
        try {
            text = skrynia.fromUtf8(await skrynia.readCacheItem(client, settings.root, settings.device, sha256, local.size));
        } catch (error) {
            if (!skrynia.isCacheObjectMissingError(error) && !skrynia.isCacheObjectDamagedError(error)) throw error;
            capabilities.logger.logWarning({ sha256, error }, 'A cache object is missing or damaged; rebuilding it from its record');
            outcome = 'rebuilt';
            const sources = await exclusive(async (db, storage) => await recordSourcesOf(db, await storage.valueRowsNamingBlob(sha256)));
            // A record inside a dropped range is read from the cache folder or the published Journal.
            const fetcher = makeCacheItemFetcher(capabilities, client, settings, heldStore(store));
            text = await rebuildBlobFromSources(sources ?? [], fetcher).catch((lost) => {
                if (isCacheItemLostError(lost)) return undefined;
                throw lost;
            });
        }
        const rebuilt = text;
        const written = rebuilt === undefined ? false : await exclusive(async (_db, storage) => {
            // A blob whose last name went while it was fetched is not written back as garbage.
            if (!storage.blobIsNamed(sha256)) return 'unnamed';
            await storage.restoreLocalBlob(sha256, rebuilt);
            return true;
        });
        if (written === 'unnamed') return 'unnamed';
        if (written !== true) {
            await rememberLostItem(store, sha256, local.size);
            throw new CacheItemLostError(sha256);
        }
        await forgetLostItem(store, sha256);
        // A value fetched back is protected from the next drop passes for a while.
        accessTimes.accessTimesOf(capabilities).noteFetched(accessTimes.valueItemName(sha256), capabilities.datetime.now().toMillis());
        return outcome;
    } finally {
        await store.close();
    }
}

module.exports = {
    dropBlob,
    fetchBlob,
    fetchBlobInto,
};
