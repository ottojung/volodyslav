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
    DIRTY_SUBLEVEL: RENDER_DIRTY_SUBLEVEL,
    STATE_SUBLEVEL: RENDER_STATE_SUBLEVEL,
    carriedRenderBase,
    dropRenderBaseAfterUnrecordedWrites,
    isReplicaRawKey,
    journalStateBeforeRender,
    recordRenderBase,
    renderChangedKeys,
    renderDirtyMark,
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
    RENDER_DIRTY_SUBLEVEL,
    RENDER_STATE_SUBLEVEL,
    carriedRenderBase,
    dropRenderBaseAfterUnrecordedWrites,
    isReplicaRawKey,
    renderDirtyMark,
    journalStateBeforeRender,
    recordRenderBase,
    renderChangedKeys,
};
