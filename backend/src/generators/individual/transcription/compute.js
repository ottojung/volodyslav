const path = require("path");
const transcribe = require("../../../transcribe");
const { isMissingDataError } = require("../../incremental_graph");

/** @typedef {import('../../incremental_graph/database/types').TranscriptionEntry} TranscriptionEntry */

/**
 * @typedef {object} TranscriptionCapabilities
 * @property {import('../../../ai/transcription').AITranscription} aiTranscription
 * @property {import('../../../environment').Environment} environment
 * @property {import('../../../logger').Logger} logger
 * @property {import('../../../random/seed').NonDeterministicSeed} seed
 * @property {import('../../../subprocess/command').Command} git
 * @property {import('../../../filesystem/reader').FileReader} reader
 * @property {import('../../../filesystem/checker').FileChecker} checker
 * @property {import('../../../level_database').LevelDatabase} levelDatabase
 */

class InvalidTranscriptionPathError extends Error {
    /**
     * @param {string} relativeAssetPath
     */
    constructor(relativeAssetPath) {
        super(`Invalid asset path for transcription: ${relativeAssetPath}`);
        this.name = "InvalidTranscriptionPathError";
        this.relativeAssetPath = relativeAssetPath;
    }
}

/**
 * @param {unknown} object
 * @returns {object is InvalidTranscriptionPathError}
 */
function isInvalidTranscriptionPathError(object) {
    return object instanceof InvalidTranscriptionPathError;
}

class TranscriptionAssetNotFoundError extends Error {
    /**
     * @param {string} relativeAssetPath
     */
    constructor(relativeAssetPath) {
        super(`File not found: ${JSON.stringify(relativeAssetPath)}`);
        this.name = "TranscriptionAssetNotFoundError";
        this.relativeAssetPath = relativeAssetPath;
    }
}

/**
 * @param {unknown} object
 * @returns {object is TranscriptionAssetNotFoundError}
 */
function isTranscriptionAssetNotFoundError(object) {
    return object instanceof TranscriptionAssetNotFoundError;
}

/**
 * @param {TranscriptionCapabilities} capabilities
 * @param {string} relativeAssetPath
 * @returns {string}
 */
function resolveAssetPath(capabilities, relativeAssetPath) {
    if (relativeAssetPath.length === 0) {
        throw new InvalidTranscriptionPathError(relativeAssetPath);
    }

    const assetsRoot = path.resolve(capabilities.environment.eventLogAssetsDirectory());
    const absoluteAssetPath = path.resolve(assetsRoot, relativeAssetPath);
    const relativeToRoot = path.relative(assetsRoot, absoluteAssetPath);

    if (
        relativeToRoot.startsWith("..") ||
        path.isAbsolute(relativeToRoot)
    ) {
        throw new InvalidTranscriptionPathError(relativeAssetPath);
    }

    return absoluteAssetPath;
}

/**
 * Confirm that the audio's contents are on this device before the AI call. The call
 * streams the file, and a node with side effects reads everything it needs before its
 * side effect (`docs/specs/skrynia-local-storage-limit.md`, "Side effects run once"):
 * a browser may keep only a file's entry, and then reading its contents throws
 * `MissingDataError`, which must stop the pull here, with nothing sent, so that the pull
 * fetches them and starts again. A Node installation keeps every file whole, so only a
 * browser installation reads it.
 * @param {TranscriptionCapabilities} capabilities
 * @param {string} absoluteAssetPath
 * @returns {Promise<void>}
 */
async function confirmAudioContents(capabilities, absoluteAssetPath) {
    if (capabilities.levelDatabase.databaseKind !== "browser") {
        return;
    }
    await capabilities.reader.readFileAsBuffer(absoluteAssetPath);
}

/**
 * Transcribes the audio file at the given asset-root-relative path.
 *
 * A missing file is a failure like a failed transcription: it throws, so the node
 * keeps the transcription it has and is tried again on the next pull.
 *
 * @param {string} relativeAssetPath - Path relative to the event-log assets root
 * @param {TranscriptionCapabilities} capabilities
 * @returns {Promise<TranscriptionEntry>}
 * @throws {TranscriptionAssetNotFoundError} If the audio file is not on this device.
 */
async function computeTranscriptionForAssetPath(relativeAssetPath, capabilities) {
    const absoluteAssetPath = resolveAssetPath(capabilities, relativeAssetPath);
    // A file that is not there is a failure of this node; data that only vau.place
    // holds now is the pull's to fetch.
    const file = await capabilities.checker.instantiate(absoluteAssetPath).catch((error) => {
        if (isMissingDataError(error)) throw error;
        return null;
    });

    capabilities.logger.logDebug(
        {
            relative_asset_path: relativeAssetPath,
            file,
        },
        "Checking transcription file existence",
    );

    if (!file) {
        throw new TranscriptionAssetNotFoundError(relativeAssetPath);
    }

    await confirmAudioContents(capabilities, absoluteAssetPath);
    const fileStream = capabilities.reader.createReadStream(file);
    const value = await transcribe.transcribeStream(capabilities, fileStream);
    capabilities.logger.logInfo(
        {
            relative_asset_path: relativeAssetPath,
            transcription_length: value.text.length,
        },
        "Transcribed event asset",
    );
    return { type: "transcription", value };
}

module.exports = {
    computeTranscriptionForAssetPath,
    isInvalidTranscriptionPathError,
    isTranscriptionAssetNotFoundError,
};
