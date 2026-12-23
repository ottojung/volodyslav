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

module.exports = {
    mediaBytes,
    uploadPendingMedia,
};
