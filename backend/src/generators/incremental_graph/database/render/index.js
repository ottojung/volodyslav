/**
 * Incremental-graph database snapshot render/scan module.
 *
 * Provides filesystem rendering (renderToFilesystem) and scanning
 * (scanFromFilesystem) for the incremental-graph database, plus the key
 * encoding helpers used by both operations.
 */

const { keyToRelativePath, relativePathToKey, serializeValue, parseValue } = require('../encoding');
const { renderToFilesystem } = require('./render');
const { scanFromFilesystem, isScanInputDirMissingError } = require('./scan');
const {
    BASE_KEY: RENDER_BASE_KEY,
    STATE_SUBLEVEL: RENDER_STATE_SUBLEVEL,
    carriedRenderBase,
    isReplicaRawKey,
    journalStateBeforeRender,
    recordRenderBase,
    renderChangedKeys,
} = require('./incremental');

module.exports = {
    keyToRelativePath,
    relativePathToKey,
    serializeValue,
    parseValue,
    renderToFilesystem,
    scanFromFilesystem,
    isScanInputDirMissingError,
    RENDER_BASE_KEY,
    RENDER_STATE_SUBLEVEL,
    carriedRenderBase,
    isReplicaRawKey,
    journalStateBeforeRender,
    recordRenderBase,
    renderChangedKeys,
};
