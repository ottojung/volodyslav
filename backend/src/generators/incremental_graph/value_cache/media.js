/**
 * Dropping the contents of a browser's media file (`docs/specs/skrynia-local-storage-limit.md`,
 * "Media"). Nothing is uploaded: once the file's manifest is on vau.place (the transport
 * store's `media-done` marker, written after the manifest's `create` succeeded or after a
 * checked download), the asset objects of spec 05 are its copy. The media library keeps
 * the file's entry (name, size, time) and drops only its contents, in one step, with a
 * marker naming the manifest and the contents' hash; a read of the contents then throws
 * `MissingDataError` (item `media`) until a fetch writes the same bytes back.
 *
 * The step runs under the exclusive lock, like a value drop, and refuses contents that
 * an operation has pinned, so what a pull just fetched stays until it is done.
 */

const skrynia = require('../../../skrynia');
const { openJoinedTransport, mediaDoneName, mediaItemOfPath } = require('../skrynia_sync');
const { holidayActivity } = require('../lock');
const { isCacheItemPinned } = require('./pins');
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
 * Drop the contents of the media file at `relativePath`, a path under the assets
 * directory such as `2027-01/05/<eventId>/photo.jpg`, and keep its entry.
 * @param {MediaCacheCapabilities} capabilities
 * @param {string} relativePath
 * @returns {Promise<DropOutcome>}
 */
async function dropMediaContents(capabilities, relativePath) {
    const library = capabilities.mediaLibrary;
    if (library.dropContents === undefined || library.droppedContents === undefined) {
        return refused('this media library keeps every file whole');
    }
    const item = mediaItemOfPath(relativePath);
    if (item === undefined) return refused('it is not a media file path');
    const file = mediaItemPath(capabilities.environment.eventLogAssetsDirectory(), item);
    if (await capabilities.checker.fileExists(file) === null) return refused('it is not on this device');
    if (await library.droppedContents(item) !== undefined) return refused('its contents are dropped already');
    const { store, settings } = await openJoinedTransport(capabilities);
    try {
        if (await store.readValue(mediaDoneName(settings, item)) !== true) {
            return refused('its manifest is not on vau.place yet');
        }
        const source = skrynia.mediaFolder(settings.root, item) + '/m';
        const dropContents = library.dropContents;
        const dropped = await holidayActivity(capabilities.sleeper, () =>
            dropContents(item, source, (sha256) => !isCacheItemPinned(sha256)));
        if (dropped === undefined) return refused('it is in use, or it changed while it was read');
        return { status: 'dropped' };
    } finally {
        await store.close();
    }
}

module.exports = {
    dropMediaContents,
};
