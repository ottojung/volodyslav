/**
 * The MIME types of the audio files the transcription services are given, by the
 * file's extension: the extension the recording was saved with names its format.
 */

const path = require("path");

/** @type {Record<string, string>} */
const MIME_TYPE_BY_EXTENSION = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
    ".webm": "audio/webm",
};

/**
 * Returns the MIME type for the given file path based on its extension.
 * @param {string} filePath
 * @returns {string | undefined}
 */
function mimeTypeForPath(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    return MIME_TYPE_BY_EXTENSION[ext];
}

module.exports = {
    MIME_TYPE_BY_EXTENSION,
    mimeTypeForPath,
};
