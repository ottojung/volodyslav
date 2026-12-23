/**
 * Media before records (decision D9): a publish waits until every local media file is
 * complete in the store, so another device never sees an event whose files are not
 * there yet.
 *
 * The device's media library is a capability: the assets directory in Node, the
 * browser's own media store in a browser. Files already uploaded are remembered in the
 * transport store, so each file is uploaded once.
 */

const skrynia = require('../../../skrynia');
const { openJoinedTransport } = require('./transport');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').LocalStore} LocalStore */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').MediaItem} MediaItem */

/** @typedef {import('../../../media_library').MediaLibrary} MediaLibrary */

/**
 * @typedef {object} MediaCapabilities
 * @property {MediaLibrary} mediaLibrary
 */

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
 * from the store and kept.
 * @param {MediaCapabilities} capabilities
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {LocalStore} store
 * @param {MediaItem} item
 * @returns {Promise<Uint8Array>}
 */
async function mediaBytes(capabilities, client, settings, store, item) {
    const local = await capabilities.mediaLibrary.read(item);
    if (local !== undefined) return local;
    const { bytes } = await skrynia.downloadMedia(client, settings.root, item);
    // A kept download is already in the store: it is never uploaded again.
    await store.writeValue(doneName(settings, item), true);
    await capabilities.mediaLibrary.keep(item, bytes);
    return bytes;
}

/**
 * The media item an assets path names, such as `/2027-01/05/<eventId>/photo.jpg`.
 * @param {string} relativePath
 * @returns {MediaItem | undefined}
 */
function mediaItemOfPath(relativePath) {
    const parts = relativePath.split('/').filter((p) => p !== '').map(decodeURIComponent);
    const [month, day, eventId, filename] = parts;
    if (parts.length !== 4 || month === undefined || day === undefined || eventId === undefined || filename === undefined) {
        return undefined;
    }
    if (!/^[0-9]{4}-[0-9]{2}$/.test(month) || !/^[0-9]{2}$/.test(day) || !/^[A-Za-z0-9_-]+$/.test(eventId)) return undefined;
    if (filename === '.' || filename === '..') return undefined;
    return { month, day, eventId, filename };
}

/**
 * Make one media file available on this device, downloading it from the store when
 * this device does not hold it (`docs/specs/skrynia-media.md`, "Download and cache").
 * @param {MediaCapabilities & import('./transport').TransportCapabilities} capabilities
 * @param {string} relativePath
 * @returns {Promise<boolean>} - Whether the file is now on this device.
 */
async function fetchMissingMedia(capabilities, relativePath) {
    const item = mediaItemOfPath(relativePath);
    if (item === undefined) return false;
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
    fetchMissingMedia,
    storedEventMedia,
    mediaBytes,
    mediaItemOfPath,
    uploadPendingMedia,
};
