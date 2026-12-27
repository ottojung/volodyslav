/**
 * Media before records (decision D9): a publish waits until every local media file is
 * complete in the store, so another device never sees an event whose files are not
 * there yet.
 *
 * The device's media library is a capability: the assets directory in Node, the
 * browser's own media store in a browser. Files already uploaded are remembered in the
 * transport store, so each file is uploaded once.
 *
 * A browser may drop the contents of a file that is in the store and keep its entry
 * (`docs/specs/skrynia-local-storage-limit.md`, "Media"). Its contents come back from
 * the store's asset objects, checked against the hash they had, never from a cache
 * folder: the file is never uploaded twice.
 */

const path = require('path');
const skrynia = require('../../../skrynia');
const { openJoinedTransport } = require('./transport');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').MediaItem} MediaItem */

/** @typedef {import('../../../media_library').MediaLibrary} MediaLibrary */

/** @typedef {import('../../../media_library').DroppedMedia} DroppedMedia */

/**
 * @typedef {object} MediaCapabilities
 * @property {MediaLibrary} mediaLibrary
 */

/** Thrown when the store's copy of a dropped file is not the contents it held. */
class DroppedMediaMismatchError extends Error {
    /**
     * @param {MediaItem} item
     * @param {DroppedMedia} dropped
     */
    constructor(item, dropped) {
        super(`The copy of ${item.month}/${item.day}/${item.eventId}/${item.filename} on vau.place (${dropped.source}) is not the file this device dropped`);
        this.name = 'DroppedMediaMismatchError';
        this.item = item;
        this.dropped = dropped;
    }
}

/**
 * @param {unknown} object
 * @returns {object is DroppedMediaMismatchError}
 */
function isDroppedMediaMismatchError(object) {
    return object instanceof DroppedMediaMismatchError;
}

/** Thrown when a path whose contents are asked for is not a media file of the assets directory. */
class NotAMediaFileError extends Error {
    /** @param {string} filePath */
    constructor(filePath) {
        super(`'${filePath}' is not a media file of the assets directory`);
        this.name = 'NotAMediaFileError';
        this.filePath = filePath;
    }
}

/**
 * @param {TransportSettings} settings
 * @param {MediaItem} item
 * @returns {string}
 */
function doneName(settings, item) {
    return 'media-done/' + skrynia.mediaFolder(settings.root, item);
}

/**
 * Upload every local media file not yet in the store.
 * @param {MediaCapabilities} capabilities
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @returns {Promise<number>} - How many files were uploaded.
 */
async function uploadPendingMedia(capabilities, client, settings, store) {
    let uploaded = 0;
    for (const item of await capabilities.mediaLibrary.list()) {
        const name = doneName(settings, item);
        if (await store.readValue(name) === true) continue;
        // Only a file already in the store is ever dropped.
        if (await capabilities.mediaLibrary.droppedContents?.(item) !== undefined) continue;
        const bytes = await capabilities.mediaLibrary.read(item);
        if (bytes === undefined) continue;
        await skrynia.uploadMedia(client, settings.tokens.media, settings.root, item, bytes);
        await store.writeValue(name, true);
        uploaded += 1;
    }
    return uploaded;
}

/**
 * The bytes of one media file: from this device when it holds them, else downloaded
 * from the store and kept. A file whose contents are dropped is downloaded and checked,
 * and its entry is left as it is: only `valueCache.fetchMediaContents` writes dropped
 * contents back, pinned and under the exclusive lock.
 * @param {MediaCapabilities} capabilities
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {MediaItem} item
 * @returns {Promise<Uint8Array>}
 */
async function mediaBytes(capabilities, client, settings, store, item) {
    const dropped = await capabilities.mediaLibrary.droppedContents?.(item);
    if (dropped !== undefined) return await downloadChecked(client, settings, item, dropped);
    const local = await capabilities.mediaLibrary.read(item);
    if (local !== undefined) return local;
    const { bytes } = await skrynia.downloadMedia(client, settings.root, item);
    // A kept download is already in the store: it is never uploaded again.
    await store.writeValue(doneName(settings, item), true);
    await capabilities.mediaLibrary.keep(item, bytes);
    return bytes;
}

/**
 * Download a dropped file's contents, checked against the hash it had.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {MediaItem} item
 * @param {DroppedMedia} dropped
 * @returns {Promise<Uint8Array>}
 */
async function downloadChecked(client, settings, item, dropped) {
    const { bytes } = await skrynia.downloadMedia(client, settings.root, item);
    if (skrynia.sha256Hex(bytes) !== dropped.sha256) throw new DroppedMediaMismatchError(item, dropped);
    return bytes;
}

/**
 * @param {Array<string>} parts
 * @returns {MediaItem | undefined}
 */
function mediaItemOfParts(parts) {
    const [month, day, eventId, filename] = parts;
    if (parts.length !== 4 || month === undefined || day === undefined || eventId === undefined || filename === undefined) {
        return undefined;
    }
    if (!/^[0-9]{4}-[0-9]{2}$/.test(month) || !/^[0-9]{2}$/.test(day) || !/^[A-Za-z0-9_-]+$/.test(eventId)) return undefined;
    if (filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\')) return undefined;
    return { month, day, eventId, filename };
}

/**
 * A path segment of an URL decoded, or `undefined` when it is not valid percent-encoding.
 * @param {string} segment
 * @returns {string | undefined}
 */
function decodedSegment(segment) {
    try {
        return decodeURIComponent(segment);
    } catch {
        return undefined;
    }
}

/**
 * The media item an assets path names, such as `/2027-01/05/<eventId>/photo.jpg`, or
 * `undefined` for any other path. A segment is decoded after the path is split, so a
 * filename whose decoded form holds `/` or `\` (`%2F`, `%5C`), which could reach out of
 * the event's folder, names no media item, and neither does a segment that is not valid
 * percent-encoding.
 * @param {string} relativePath
 * @returns {MediaItem | undefined}
 */
function mediaItemOfPath(relativePath) {
    const decoded = relativePath.split('/').filter((p) => p !== '').map(decodedSegment);
    /** @type {Array<string>} */
    const parts = [];
    for (const part of decoded) {
        if (part === undefined) return undefined;
        parts.push(part);
    }
    return mediaItemOfParts(parts);
}

/**
 * The media item of a file under the assets directory, or `undefined` for any other
 * path.
 * @param {string} assetsDirectory
 * @param {string} filePath
 * @returns {MediaItem | undefined}
 */
function mediaItemOfFile(assetsDirectory, filePath) {
    const relative = path.relative(path.resolve(assetsDirectory), path.resolve(filePath));
    if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
    return mediaItemOfParts(relative.split('/'));
}

/**
 * Make one media file available on this device, downloading it from the store when
 * this device does not hold it (`docs/specs/skrynia-media.md`, "Download and cache").
 * A file whose contents are dropped is left to `valueCache.fetchMediaContents`.
 * @param {MediaCapabilities & import('./transport').TransportCapabilities} capabilities
 * @param {string} relativePath
 * @returns {Promise<boolean>} - Whether the file's contents are now on this device.
 */
async function fetchMissingMedia(capabilities, relativePath) {
    const item = mediaItemOfPath(relativePath);
    if (item === undefined) return false;
    if (await capabilities.mediaLibrary.droppedContents?.(item) !== undefined) return false;
    if (await capabilities.mediaLibrary.read(item) !== undefined) return true;
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        await mediaBytes(capabilities, client, settings, store, item);
        return true;
    } finally {
        await store.close();
    }
}

/**
 * Download the dropped contents of the media file at `filePath`, an absolute path under
 * the assets directory, from the store, checked against the hash they had
 * (`docs/specs/skrynia-local-storage-limit.md`, "Media"). Nothing is written: the
 * caller writes them back. Answers `undefined` when the contents are not dropped.
 * @param {MediaCapabilities & import('./transport').TransportCapabilities} capabilities
 * @param {string} filePath
 * @returns {Promise<{ item: MediaItem, dropped: DroppedMedia, bytes: Uint8Array } | undefined>}
 */
async function downloadDroppedMedia(capabilities, filePath) {
    const item = mediaItemOfFile(capabilities.environment.eventLogAssetsDirectory(), filePath);
    if (item === undefined) throw new NotAMediaFileError(filePath);
    const dropped = await capabilities.mediaLibrary.droppedContents?.(item);
    if (dropped === undefined) return undefined;
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        return { item, dropped, bytes: await downloadChecked(client, settings, item, dropped) };
    } finally {
        await store.close();
    }
}

/**
 * The names of the files the store holds for one event.
 * @param {import('./transport').TransportCapabilities} capabilities
 * @param {{ month: string, day: string, eventId: string }} event
 * @returns {Promise<Array<string>>}
 */
async function storedEventMedia(capabilities, event) {
    const { store, settings, client } = await openJoinedTransport(capabilities);
    try {
        return await skrynia.listEventMedia(client, settings.tokens.read, settings.root, event);
    } finally {
        await store.close();
    }
}

module.exports = {
    doneName,
    downloadDroppedMedia,
    fetchMissingMedia,
    isDroppedMediaMismatchError,
    mediaItemOfFile,
    storedEventMedia,
    mediaBytes,
    mediaItemOfPath,
    uploadPendingMedia,
};
