const fs = require("fs").promises;

class FileMoverError extends Error {
    /**
     * @param {string} message
     * @param {string} sourcePath
     * @param {string} destinationPath
     * @param {unknown} [cause] - What the file system failed with, a browser's full storage for one.
     */
    constructor(message, sourcePath, destinationPath, cause) {
        super(message);
        this.name = "FileMoverError";
        this.sourcePath = sourcePath;
        this.destinationPath = destinationPath;
        if (cause !== undefined) this.cause = cause;
    }
}

class DestinationExistsError extends FileMoverError {
    /**
     * @param {string} sourcePath
     * @param {string} destinationPath
     * @param {"EEXIST" | "ENOTEMPTY"} code
     */
    constructor(sourcePath, destinationPath, code) {
        super(
            `Cannot move directory from ${sourcePath} to ${destinationPath}: destination already exists`,
            sourcePath,
            destinationPath
        );
        this.name = "DestinationExistsError";
        this.code = code;
    }
}

/**
 * Checks if the error is a FileMoverError.
 * @param {unknown} object
 * @returns {object is FileMoverError}
 */
function isFileMoverError(object) {
    return object instanceof FileMoverError;
}

/**
 * @param {unknown} object
 * @returns {object is DestinationExistsError}
 */
function isDestinationExistsError(object) {
    return object instanceof DestinationExistsError;
}

/**
 * @typedef {import('./file').ExistingFile} ExistingFile
 */

/**
 * @typedef {object} FileMover
 * @property {typeof moveDirectory} moveDirectory
 * @property {typeof moveFile} moveFile
 */

/**
 * Moves (renames) a directory.
 * @param {string} sourcePath
 * @param {string} destinationPath
 * @returns {Promise<void>}
 */
async function moveDirectory(sourcePath, destinationPath) {
    try {
        await fs.rename(sourcePath, destinationPath);
    } catch (error) {
        if (
            error !== null &&
            typeof error === "object" &&
            "code" in error &&
            (error.code === "EEXIST" || error.code === "ENOTEMPTY")
        ) {
            throw new DestinationExistsError(
                sourcePath,
                destinationPath,
                error.code
            );
        }
        throw new FileMoverError(
            `Failed to move directory from ${sourcePath} to ${destinationPath}: ${String(error)}`,
            sourcePath,
            destinationPath,
            error
        );
    }
}

/**
 * Moves (renames) a file, in one step, to a path on the same filesystem. A file already
 * at that path is replaced.
 * @param {ExistingFile} file
 * @param {string} destinationPath
 * @returns {Promise<void>}
 */
async function moveFile(file, destinationPath) {
    try {
        await fs.rename(file.path, destinationPath);
    } catch (error) {
        throw new FileMoverError(
            `Failed to move file from ${file.path} to ${destinationPath}: ${String(error)}`,
            file.path,
            destinationPath,
            error
        );
    }
}

/**
 * @returns {FileMover}
 */
function make() {
    return {
        moveDirectory,
        moveFile,
    };
}

module.exports = {
    isFileMoverError,
    isDestinationExistsError,
    make,
};
