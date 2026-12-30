/**
 *
 * Purpose:
 *   This module provides a unified abstraction for safely creating files and directories
 *   in the filesystem, decoupling low-level fs.writeFile and fs.mkdir calls from application logic.
 *
 * Why this Module Exists:
 *   Direct filesystem operations can scatter try/catch blocks and inconsistent error handling
 *   throughout the codebase. Centralizing creation logic here ensures a single place to
 *   manage and categorize errors, keeping application code clean and maintainable.
 *
 * Conceptual Design Principles:
 *   • Single Responsibility - Focused solely on the semantics of file and directory creation.
 *   • Error Categorization - Distinguishes between different creation failures (FileCreatorError)
 *     for precise caller handling.
 *   • Promise-Based API - Leverages async/await for clear asynchronous flows.
 *   • Factory Pattern - Exposes a make() function for easy dependency injection or mocking.
 */

const fs = require("fs").promises;
const path = require("path");
const os = require("os");
const { makeEmpty } = require("./file");

class FileCreatorError extends Error {
    /**
     * @param {string} message
     * @param {string} filePath
     * @param {unknown} [cause] - What the file system failed with, a browser's full storage for one.
     */
    constructor(message, filePath, cause) {
        super(message);
        this.filePath = filePath;
        if (cause !== undefined) this.cause = cause;
    }
}

/**
 * Checks if the error is a FileCreatorError.
 * @param {unknown} object - The error to check.
 * @returns {object is FileCreatorError}
 */
function isFileCreatorError(object) {
    return object instanceof FileCreatorError;
}

/**
 * @typedef {import('./file').ExistingFile} ExistingFile
 */

/**
 * @typedef {object} FileCreator
 * @property {typeof createFile} createFile
 * @property {typeof createDirectory} createDirectory
 * @property {typeof createTemporaryDirectory} createTemporaryDirectory
 */

/**
 * Creates a file at the specified path.
 * @param {string} filePath - The path to the file to create.
 * @returns {Promise<ExistingFile>} - A promise that resolves when the file is created.
 */
async function createFile(filePath) {
    try {
        // Ensure the directory exists
        await createDirectory(path.dirname(filePath));
        return await makeEmpty(filePath);
    } catch (err) {
        throw new FileCreatorError(
            `Failed to create file: ${filePath}`,
            filePath,
            err
        );
    }
}

/**
 * Creates a directory at the specified path.
 * @param {string} dirPath - The path to the directory to create.
 * @returns {Promise<void>} - A promise that resolves when the directory is created.
 */
async function createDirectory(dirPath) {
    try {
        await fs.mkdir(dirPath, { recursive: true });
    } catch (err) {
        throw new FileCreatorError(
            `Failed to create directory: ${dirPath}`,
            dirPath,
            err
        );
    }
}

/**
 * Creates a unique temporary directory.
 * When `baseDir` is provided, the directory is created inside `baseDir`
 * (which must already exist or be creatable).  When omitted, the OS temp
 * directory (`os.tmpdir()`) is used.
 *
 * Creating the temp directory under the same mount point as the eventual
 * destination is important when the directory will later be moved via a
 * rename-based API (e.g. `moveDirectory`), which fails with EXDEV across
 * different mount points.
 *
 * @param {string} [baseDir] - Optional base directory for the temporary directory.
 * @returns {Promise<string>} - A promise that resolves to the path of the created temporary directory.
 */
async function createTemporaryDirectory(baseDir) {
    const base = baseDir !== undefined ? baseDir : os.tmpdir();
    try {
        return await fs.mkdtemp(path.join(base, "volodyslav-tmp-"));
    } catch (err) {
        throw new FileCreatorError(
            `Failed to create temporary directory`,
            base,
            err
        );
    }
}

function make() {
    return {
        createFile,
        createDirectory,
        createTemporaryDirectory,
    };
}

module.exports = {
    isFileCreatorError,
    make,
};
