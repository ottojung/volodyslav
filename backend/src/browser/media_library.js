/**
 * The media library of a browser: the assets directory in the virtual file system, as
 * in Node, plus the operations that let a file's contents be dropped while its entry
 * stays (`docs/specs/skrynia-local-storage-limit.md`, "Media").
 */

const { mediaItemPath } = require("../media_library");

/** @typedef {import('../media_library').MediaLibrary} MediaLibrary */
/** @typedef {import('./virtual_fs').VirtualFs} VirtualFs */

/**
 * @param {MediaLibrary} base - The library over the assets directory (`media_library` `make`).
 * @param {VirtualFs} vfs - The file system that directory lives in.
 * @param {() => string} assetsDirectory
 * @returns {MediaLibrary}
 */
function makeBrowserMediaLibrary(base, vfs, assetsDirectory) {
    /** @param {import('../skrynia').MediaItem} item */
    const at = (item) => mediaItemPath(assetsDirectory(), item);
    return {
        list: () => base.list(),
        read: (item) => base.read(item),
        keep: (item, bytes) => base.keep(item, bytes),
        droppedContents: async (item) => vfs.droppedContents(at(item)),
        dropContents: (item, source, admit) => vfs.dropContents(at(item), source, admit),
        restoreContents: (item, bytes) => vfs.restoreContents(at(item), bytes),
        storedFileBytes: () => vfs.contentBytes(),
        storedContentBytes: (item) => vfs.contentSize(at(item)),
    };
}

module.exports = {
    makeBrowserMediaLibrary,
};
