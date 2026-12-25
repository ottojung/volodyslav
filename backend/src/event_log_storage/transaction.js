/**
 * Implements transactional storage updates for event log entries and config.
 *
 * Call `transaction(transformation)` with a function that uses
 * `storage.addEntry(entry, assets)` to queue entries and assets,
 * `storage.deleteEntry(id)` and `storage.restoreEntry(id)` to queue deletions and
 * restorations, and `storage.setConfig(config)` to queue config updates. Event and
 * config values are persisted through the incremental graph; queued assets are
 * copied before the graph update and cleaned up again if the graph update fails. An
 * asset appears at its target path only once it is complete: it is written elsewhere
 * and then renamed, so an assets synchronization never sees a part of it.
 *
 * When a transaction returns, what it saved is on disk: each asset is synced before
 * the graph update, and the graph syncs the writes of entries, deletions and config.
 * A caller may therefore delete its own original of an asset right away.
 *
 * Deleting an entry does not remove it from `all_events`: its id is added to
 * `deleted_entries`, and the nodes that show entries leave it out. Restoring it
 * takes the id out again. Deleting an entry and adding an entry with the same id
 * in one transaction replaces the entry instead.
 */

const path = require("path");
const event = require("../event");
const asset = event.asset;
const { targetPath, unfinishedDir } = asset;
const { make: makeEventLogStorage } = require("./class");

/** @typedef {import("../event").Asset} Asset */
/** @typedef {import("./class").EventLogStorage} EventLogStorage */
/** @typedef {import("./class").EventLogStorageCapabilities} EventLogStorageCapabilities */

/**
 * Error thrown when a requested entry deletion targets IDs that do not exist
 * in the event log.
 */
class EntryNotFoundError extends Error {
    /**
     * @param {string} message
     */
    constructor(message) {
        super(message);
        this.name = "EntryNotFoundError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is EntryNotFoundError}
 */
function isEntryNotFoundError(object) {
    return object instanceof EntryNotFoundError;
}

/**
 * Sync the directory of a new asset and every directory above it up to the assets
 * root, any of which may have been created for it.
 * @param {EventLogStorageCapabilities} capabilities
 * @param {string} assetPath
 * @returns {Promise<void>}
 */
async function syncAssetDirectories(capabilities, assetPath) {
    const root = path.resolve(capabilities.environment.eventLogAssetsDirectory());
    let directory = path.dirname(path.resolve(assetPath));
    while (directory.startsWith(root + path.sep)) {
        await capabilities.writer.syncDirectory(directory);
        directory = path.dirname(directory);
    }
    await capabilities.writer.syncDirectory(root);
}

/**
 * @param {EventLogStorageCapabilities} capabilities
 * @param {Array<Asset>} assets
 * @returns {Promise<void>}
 */
async function copyAssets(capabilities, assets) {
    for (const asset of assets) {
        const destination = targetPath(capabilities, asset);
        // One name per event is enough: its assets are written one after another.
        const unfinished = path.join(unfinishedDir(capabilities), asset.event.id.identifier);
        const buffer = await asset.file.data();
        try {
            const file = await capabilities.creator.createFile(unfinished);
            await capabilities.writer.writeBuffer(file, buffer);
            await capabilities.writer.syncFile(file);
            await capabilities.creator.createDirectory(path.dirname(destination));
            await capabilities.mover.moveFile(file, destination);
        } catch (error) {
            // What cannot be deleted now is deleted at the next start.
            await capabilities.deleter.deleteFile(unfinished).catch(() => {});
            throw error;
        }
        await syncAssetDirectories(capabilities, destination);
    }
}

/**
 * Delete what a crash left of assets which were being written. Call it at startup,
 * when nothing is being written.
 * @param {Pick<EventLogStorageCapabilities, "deleter" | "environment" | "logger" | "datetime">} capabilities
 * @returns {Promise<void>}
 */
async function deleteUnfinishedAssets(capabilities) {
    const directory = unfinishedDir(capabilities);
    try {
        await capabilities.deleter.deleteDirectory(directory);
    } catch (error) {
        // They only take up space, which is no reason not to start.
        const msg = error instanceof Error ? error.message : String(error);
        capabilities.logger.logWarning({ directory, error: msg }, "Failed to delete unfinished assets");
    }
}

/**
 * @param {EventLogStorageCapabilities} capabilities
 * @param {EventLogStorage} eventLogStorage
 * @returns {Promise<void>}
 */
async function cleanupAssets(capabilities, eventLogStorage) {
    for (const asset of eventLogStorage.getNewAssets()) {
        const assetPath = targetPath(capabilities, asset);
        try {
            await capabilities.deleter.deleteFile(assetPath);
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            capabilities.logger.logWarning(
                {
                    file: assetPath,
                    error: msg,
                },
                `Failed to remove asset file ${assetPath}. This may be due to the file being in use or not existing.`
            );
        }
    }
}

/**
 * @template T
 * @typedef {(eventLogStorage: EventLogStorage) => Promise<T>} Transformation
 */

/**
 * Applies a transformation within an event log transaction.
 * @template T
 * @param {EventLogStorageCapabilities} capabilities
 * @param {Transformation<T>} transformation
 * @returns {Promise<T>}
 */
async function transaction(capabilities, transformation) {
    const eventLogStorage = makeEventLogStorage(capabilities);
    let assetsAreSaved = false;
    try {
        const result = await transformation(eventLogStorage);
        const deletedIds = Array.from(eventLogStorage.getDeletedIds()).map(
            (id) => id.identifier
        );
        const restoredIds = eventLogStorage.getRestoredIds().map(
            (id) => id.identifier
        );
        const existingEvents = await capabilities.interface.getAllEvents();
        const existingIds = new Set(existingEvents.map((entry) => entry.id.identifier));
        const newIds = new Set(eventLogStorage.getNewEntries().map((entry) => entry.id.identifier));
        const replacedIds = new Set(
            deletedIds.filter((id) => existingIds.has(id) && newIds.has(id))
        );

        /** @type {Set<string> | null} */
        let deletedSet = null;
        if (deletedIds.length > 0 || restoredIds.length > 0) {
            deletedSet = new Set(await capabilities.interface.getDeletedEntryIds());
        }

        if (deletedSet !== null && deletedIds.length > 0) {
            const shown = deletedSet;
            const hasExistingDeletion = deletedIds.some(
                (id) => replacedIds.has(id) || (existingIds.has(id) && !shown.has(id))
            );
            const allDeletionsWereAbsorbed = deletedIds.every((id) =>
                eventLogStorage.getAbsorbedDeletionIds().has(id)
            );
            if (!hasExistingDeletion && !allDeletionsWereAbsorbed) {
                throw new EntryNotFoundError(
                    `Entry not found: ${deletedIds.join(", ")}`
                );
            }
        }

        if (deletedSet !== null && restoredIds.length > 0) {
            const hidden = deletedSet;
            const missing = restoredIds.filter((id) => !hidden.has(id));
            if (missing.length > 0) {
                throw new EntryNotFoundError(
                    `Deleted entry not found: ${missing.join(", ")}`
                );
            }
        }

        await copyAssets(capabilities, eventLogStorage.getNewAssets());

        const newConfig = eventLogStorage.getNewConfig();
        if (newConfig !== null) {
            await capabilities.interface.setConfig(newConfig);
        }

        if (eventLogStorage.getNewEntries().length > 0) {
            // Each new entry is merged in, so it is added or replaces the entry with
            // its id; concurrent additions on other devices are kept.
            await capabilities.interface.mergeEntries(eventLogStorage.getNewEntries());
            // The entries are saved, so their copied assets belong to them and
            // must stay even if a later write fails.
            assetsAreSaved = true;
        }

        if (deletedSet !== null) {
            // Deleting merges the entry's id into `deleted_entries`; replacing or
            // restoring an entry merges its id out, which shows it again. A change
            // to an id already in that state changes nothing and writes nothing.
            const deleted = deletedIds.filter((id) => existingIds.has(id) && !replacedIds.has(id));
            const restored = [...new Set([...replacedIds, ...restoredIds])];
            await capabilities.interface.changeDeletedEntryIds(deleted, restored);
        }

        return result;
    } catch (error) {
        if (!assetsAreSaved) {
            await cleanupAssets(capabilities, eventLogStorage);
        }
        throw error;
    }
}

module.exports = { transaction, deleteUnfinishedAssets, isEntryNotFoundError };
