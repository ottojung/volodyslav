/**
 *
 * Purpose:
 *   This module provides a unified abstraction for safely writing content to existing files
 *   in the filesystem, decoupling low-level fs.writeFile calls from application logic.
 *
 * Why this Module Exists:
 *   Direct filesystem operations can scatter try/catch blocks and inconsistent error handling
 *   throughout the codebase. Centralizing writing logic here ensures a single place to
 *   manage and categorize errors, keeping application code clean and maintainable.
 *
 * Note that this module does not create files; it assumes the file already exists.
 *
 * Conceptual Design Principles:
 *   • Single Responsibility - Focused solely on the semantics of file writing.
 *   • Error Categorization - Distinguishes between different writing failures (FileWriterError)
 *     for precise caller handling.
 *   • Promise-Based API - Leverages async/await for clear asynchronous flows.
 *   • Factory Pattern - Exposes a make() function for easy dependency injection or mocking.
 */

const fs = require("fs").promises;

class FileWriterError extends Error {
    /**
     * @param {string} message
     * @param {string} filePath
     * @param {unknown} cause - What the file system failed with, a browser's full storage for one.
     */
    constructor(message, filePath, cause) {
        super(message);
        this.name = "FileWriterError";
        this.filePath = filePath;
        this.cause = cause;
    }
}

/**
 * Checks if the error is a FileWriterError.
 * @param {unknown} object - The error to check.
 * @returns {object is FileWriterError}
 */
function isFileWriterError(object) {
    return object instanceof FileWriterError;
}

/**
 * @typedef {import('./file').ExistingFile} ExistingFile
 */

/**
 * @typedef {object} FileWriter
 * @property {typeof writeFile} writeFile
 * @property {typeof writeBuffer} writeBuffer
 * @property {typeof syncFile} syncFile
 * @property {typeof syncDirectory} syncDirectory
 */

/**
 * Writes content to an existing file.
 * @param {ExistingFile} file - The existing file to write to.
 * @param {string} content - The content to write to the file.
 * @returns {Promise<void>} - A promise that resolves when the content is written.
 */
async function writeFile(file, content) {
    try {
        await fs.writeFile(file.path, content);
    } catch (err) {
        throw new FileWriterError(
            `Failed to write to file: ${file.path}`,
            file.path,
            err
        );
    }
}

/**
 * Writes a binary buffer to an existing file.
 * @param {ExistingFile} file - The existing file to write to.
 * @param {Buffer} data - The binary data to write.
 * @returns {Promise<void>} - A promise that resolves when the data is written.
 */
async function writeBuffer(file, data) {
    try {
        await fs.writeFile(file.path, data);
    } catch (err) {
        throw new FileWriterError(
            `Failed to write buffer to file: ${file.path}`,
            file.path,
            err
        );
    }
}

/**
 * What a filesystem answers when it has no way to sync the file or directory.
 */
const SYNC_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"]);

/**
 * What a platform answers when a directory cannot be opened for syncing at all.
 */
const DIRECTORY_SYNC_UNSUPPORTED_CODES = new Set([...SYNC_UNSUPPORTED_CODES, "EISDIR", "EPERM", "EACCES", "EBADF"]);

/**
 * @param {string} targetPath
 * @param {string} flags
 * @param {Set<string>} unsupportedCodes
 * @returns {Promise<void>}
 */
async function syncPath(targetPath, flags, unsupportedCodes) {
    try {
        const handle = await fs.open(targetPath, flags);
        try {
            await handle.sync();
        } finally {
            await handle.close();
        }
    } catch (err) {
        if (err !== null && typeof err === "object" && "code" in err && unsupportedCodes.has(String(err.code))) {
            return;
        }
        throw new FileWriterError(
            `Failed to sync to disk: ${targetPath}: ${String(err)}`,
            targetPath,
            err
        );
    }
}

/**
 * Returns once the file's written content is on disk, so a power loss right after
 * keeps it. On a filesystem which cannot sync, returns without that guarantee.
 * @param {ExistingFile} file
 * @returns {Promise<void>}
 */
async function syncFile(file) {
    await syncPath(file.path, "r+", SYNC_UNSUPPORTED_CODES);
}

/**
 * Returns once the names of the files and directories created in a directory are on
 * disk. On a platform which cannot sync directories, returns without that guarantee.
 * @param {string} directoryPath
 * @returns {Promise<void>}
 */
async function syncDirectory(directoryPath) {
    await syncPath(directoryPath, "r", DIRECTORY_SYNC_UNSUPPORTED_CODES);
}

/**
 * Creates a FileWriter instance.
 * @returns {FileWriter} - A FileWriter instance.
 */
function make() {
    return {
        writeFile,
        writeBuffer,
        syncFile,
        syncDirectory,
    };
}

module.exports = {
    isFileWriterError,
    make,
};
