/**
 * Dropping the contents of a browser's media file (`docs/specs/skrynia-local-storage-limit.md`,
 * "Media"). Nothing is uploaded: once the file's manifest is on vau.place (the transport
 * store's `media-done` marker, written after the manifest's `create` succeeded or after a
 * checked download) and that manifest names the bytes held here (read again at each
 * drop, since the file could have been written since), the asset objects of spec 05 are
 * its copy. The media library keeps
 * the file's entry (name, size, time) and drops only its contents, in one step, with a
 * marker naming the manifest and the contents' hash; a read of the contents then throws
 * `MissingDataError` (item `media`) until a fetch writes the same bytes back.
 *
 * The step runs under the exclusive lock, like a value drop, and refuses contents that
 * an operation has pinned, so what a pull just fetched stays until it is done.
 *
 * Fetching the contents back (`fetchMediaContents`) is the one way they are written
 * back, for the pull loop and for an element request alike: the download runs with no
 * lock held and the contents pinned, the write runs under the exclusive lock, and the
 * fetch is recorded so the next drop passes leave the file alone for a while.
 */

const skrynia = require('../../../skrynia');
const { downloadDroppedMedia, mediaDoneName, mediaItemOfFile, mediaItemOfPath, withJoinedTransport } = require('../skrynia_sync');
const { holidayActivity } = require('../lock');
const { accessTimes } = require('../database');
const { isCacheItemPinned, pinCacheItem } = require('./pins');
const { mediaItemPath } = require('../../../media_library');

/** @typedef {import('./drop_fetch').ValueCacheCapabilities & { mediaLibrary: import('../../../media_library').MediaLibrary }} MediaCacheCapabilities */
/** @typedef {import('./drop_fetch').DropOutcome} DropOutcome */

/**
 * @param {string} reason
 * @returns {DropOutcome}
 */
function refused(reason) {
    return { status: 'refused', reason };
}

/**
 * The hash of the bytes the manifest of `item` on vau.place names, or `undefined` when
 * there is no readable manifest: none is there, or it is damaged, which is logged. Either
 * way the contents are not provably uploaded, so they stay, and a drop pass goes on with
 * its next item. Other errors, such as no answer, are thrown.
 * @param {import('../../../logger').Logger} logger
 * @param {skrynia.GrantClient} client
 * @param {skrynia.Root} root
 * @param {skrynia.MediaItem} item
 * @returns {Promise<string | undefined>}
 */
async function uploadedHash(logger, client, root, item) {
    try {
        return (await skrynia.readMediaManifest(client, root, item)).sha256;
    } catch (error) {
        if (skrynia.isRefusal(error, 'object_not_found')) return undefined;
        if (skrynia.isMediaIntegrityError(error)) {
            logger.logWarning({ item, error }, 'The manifest of a media file on vau.place is damaged; its contents stay on this device');
            return undefined;
        }
        throw error;
    }
}

/**
 * Drop the contents of the media file at `relativePath`, a path under the assets
 * directory such as `2027-01/05/<eventId>/photo.jpg`, and keep its entry.
 * @param {MediaCacheCapabilities} capabilities
 * @param {string} relativePath
 * @param {import('../skrynia_sync').JoinedTransport} [transport] - A transport the caller keeps open; by default one is opened.
 * @returns {Promise<DropOutcome>}
 */
async function dropMediaContents(capabilities, relativePath, transport = undefined) {
    const library = capabilities.mediaLibrary;
    const dropContents = library.dropContents;
    if (dropContents === undefined || library.droppedContents === undefined) {
        return refused('this media library keeps every file whole');
    }
    const item = mediaItemOfPath(relativePath);
    if (item === undefined) return refused('it is not a media file path');
    const file = mediaItemPath(capabilities.environment.eventLogAssetsDirectory(), item);
    if (await capabilities.checker.fileExists(file) === null) return refused('it is not on this device');
    if (await library.droppedContents(item) !== undefined) return refused('its contents are dropped already');
    return await withJoinedTransport(capabilities, transport, async ({ store, settings, client }) => {
        if (await store.readValue(mediaDoneName(settings, item)) !== true) {
            return refused('its manifest is not on vau.place yet');
        }
        // The marker says a manifest is there, not that it holds these bytes: the file
        // could have been written again since. Only the bytes the manifest names go.
        const uploaded = await uploadedHash(capabilities.logger, client, settings.root, item);
        if (uploaded === undefined) return refused('its manifest on vau.place cannot be read');
        const source = skrynia.mediaFolder(settings.root, item) + '/m';
        const dropped = await holidayActivity(capabilities.sleeper, () =>
            dropContents(item, source, (sha256) => sha256 === uploaded && !isCacheItemPinned(sha256)));
        if (dropped === undefined) {
            return refused('it is in use, it changed while it was read, or its bytes are not the ones on vau.place');
        }
        /** @type {DropOutcome} */
        const outcome = { status: 'dropped' };
        return outcome;
    });
}

/**
 * The access-table name of a media item's contents.
 * @param {import('../../../skrynia').MediaItem} item
 * @returns {string}
 */
function mediaItemNameOf(item) {
    return accessTimes.mediaItemName([item.month, item.day, item.eventId, item.filename].join('/'));
}

/**
 * Bring back the dropped contents of the media file at `filePath`, an absolute path
 * under the assets directory: download them with no lock held and their hash pinned,
 * check them, and write them back into the file's entry under the exclusive lock.
 * @param {MediaCacheCapabilities} capabilities
 * @param {string} filePath
 * @returns {Promise<'present' | 'fetched'>} - `present` when the contents were here already.
 */
async function fetchMediaContents(capabilities, filePath) {
    const library = capabilities.mediaLibrary;
    const item = mediaItemOfFile(capabilities.environment.eventLogAssetsDirectory(), filePath);
    const dropped = item === undefined ? undefined : await library.droppedContents?.(item);
    // A path that names no media file is refused by the download.
    if (item !== undefined && dropped === undefined) return 'present';
    const release = dropped === undefined ? () => undefined : pinCacheItem(dropped.sha256);
    try {
        const downloaded = await downloadDroppedMedia(capabilities, filePath);
        if (downloaded === undefined) return 'present';
        const restoreContents = library.restoreContents;
        if (restoreContents !== undefined) {
            await holidayActivity(capabilities.sleeper, () => restoreContents(downloaded.item, downloaded.bytes));
        }
        accessTimes.accessTimesOf(capabilities).noteFetched(mediaItemNameOf(downloaded.item), capabilities.datetime.now().toMillis());
        return 'fetched';
    } finally {
        release();
    }
}

/**
 * Record a use of a media file's contents, such as an element request, for the drop pass.
 * @param {{ levelDatabase: object, datetime: import('../../../datetime').Datetime }} capabilities
 * @param {import('../../../skrynia').MediaItem} item
 */
function noteMediaUse(capabilities, item) {
    accessTimes.accessTimesOf(capabilities).touch(mediaItemNameOf(item));
}

module.exports = {
    dropMediaContents,
    fetchMediaContents,
    mediaItemNameOf,
    noteMediaUse,
};
