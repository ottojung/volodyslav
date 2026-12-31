/**
 * The media library of a Node installation: the event assets directory,
 * `<assets>/<YYYY-MM>/<DD>/<eventId>/<filename>`, the same layout the store keeps under
 * `R/a/` (`docs/specs/skrynia-media.md`).
 */

const path = require("path");

/** @typedef {import('../skrynia').MediaItem} MediaItem */

/**
 * What a file whose contents are dropped stands for: the hash of its contents, and the
 * manifest on vau.place they come back from.
 * @typedef {{ sha256: string, source: string }} DroppedMedia
 */

/**
 * A browser's media library can drop a file's contents and keep its entry
 * (`docs/specs/skrynia-local-storage-limit.md`, "Media"); a Node installation's keeps
 * every file whole and has none of the optional operations.
 * @typedef {object} MediaLibrary
 * @property {() => Promise<Array<MediaItem>>} list - Every original held on this device.
 * @property {(item: MediaItem) => Promise<Uint8Array | undefined>} read - Original or kept bytes.
 *   Throws `MissingDataError` when the item's contents are dropped.
 * @property {(item: MediaItem, bytes: Uint8Array) => Promise<void>} keep - Keep downloaded bytes.
 * @property {(item: MediaItem) => Promise<DroppedMedia | undefined>} [droppedContents] - What a
 *   dropped item stands for, or `undefined` when its contents are here or it is not here.
 * @property {(item: MediaItem, source: string, admit: (sha256: string) => boolean) => Promise<DroppedMedia | undefined>} [dropContents] -
 *   Drop the item's contents and keep its entry; `undefined` when nothing was dropped.
 * @property {(item: MediaItem, bytes: Uint8Array) => Promise<boolean>} [restoreContents] - Write
 *   a dropped item's contents back; the bytes must be the ones it held.
 * @property {() => number} [storedFileBytes] - The bytes of every file's contents the
 *   browser's file system stores, media and the rest.
 * @property {(item: MediaItem) => number | undefined} [storedContentBytes] - The bytes of one
 *   item's contents this device stores, or `undefined` when they are dropped or it is not here.
 */

/**
 * @typedef {object} MediaLibraryCapabilities
 * @property {import('../environment').Environment} environment
 * @property {import('../filesystem/checker').FileChecker} checker
 * @property {import('../filesystem/dirscanner').DirScanner} scanner
 * @property {import('../filesystem/reader').FileReader} reader
 * @property {import('../filesystem/creator').FileCreator} creator
 * @property {import('../filesystem/writer').FileWriter} writer
 */

/**
 * @param {MediaLibraryCapabilities} capabilities
 * @param {string} directory
 * @returns {Promise<Array<string>>} - Member names, sorted.
 */
async function members(capabilities, directory) {
    if ((await capabilities.checker.directoryExists(directory)) === null) return [];
    const entries = await capabilities.scanner.scanDirectory(directory);
    return entries.map((e) => path.basename(e.path)).sort();
}

/**
 * Where an item is kept under the assets directory.
 * @param {string} assetsDirectory
 * @param {MediaItem} item
 * @returns {string}
 */
function mediaItemPath(assetsDirectory, item) {
    return path.join(assetsDirectory, item.month, item.day, item.eventId, item.filename);
}

/**
 * @param {MediaLibraryCapabilities} capabilities
 * @param {MediaItem} item
 * @returns {string}
 */
function itemPath(capabilities, item) {
    return mediaItemPath(capabilities.environment.eventLogAssetsDirectory(), item);
}

/**
 * @param {() => MediaLibraryCapabilities} getCapabilities
 * @returns {MediaLibrary}
 */
function make(getCapabilities) {
    return {
        async list() {
            const capabilities = getCapabilities();
            const base = capabilities.environment.eventLogAssetsDirectory();
            /** @type {Array<MediaItem>} */
            const items = [];
            for (const month of await members(capabilities, base)) {
                if (!/^[0-9]{4}-[0-9]{2}$/.test(month)) continue;
                for (const day of await members(capabilities, path.join(base, month))) {
                    if (!/^[0-9]{2}$/.test(day)) continue;
                    for (const eventId of await members(capabilities, path.join(base, month, day))) {
                        if (!/^[A-Za-z0-9_-]+$/.test(eventId)) continue;
                        const eventDirectory = path.join(base, month, day, eventId);
                        for (const filename of await members(capabilities, eventDirectory)) {
                            if ((await capabilities.checker.fileExists(path.join(eventDirectory, filename))) === null) continue;
                            items.push({ month, day, eventId, filename });
                        }
                    }
                }
            }
            return items;
        },
        async read(item) {
            const capabilities = getCapabilities();
            const file = itemPath(capabilities, item);
            if ((await capabilities.checker.fileExists(file)) === null) return undefined;
            return new Uint8Array(await capabilities.reader.readFileAsBuffer(file));
        },
        async keep(item, bytes) {
            const capabilities = getCapabilities();
            const created = await capabilities.creator.createFile(itemPath(capabilities, item));
            await capabilities.writer.writeBuffer(created, Buffer.from(bytes));
        },
    };
}

module.exports = {
    make,
    mediaItemPath,
};
