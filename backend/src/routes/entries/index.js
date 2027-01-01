const express = require("express");
const upload = require("../../storage");
const { random: randomRequestId } = require("../../request_identifier");
const { handleEntryPost } = require("./post");
const { handleEntriesGet } = require("./list");
const { handleEntryDelete } = require("./delete");
const { handleEntryRestore } = require("./restore");
const { handleEntryGetById } = require("./get_by_id");
const { handleAdditionalProperties } = require("./additional_properties");
const { handleEntryAssets } = require("./assets");
const { isFilenameValidationError } = require("../../temporary");
const { answerNeedsVauPlace } = require("../needs_vau_place");
const { answerStorageFull } = require("../../storage_full");

/**
/**
 * @typedef {import('../../environment').Environment} Environment
 * @typedef {import('../../logger').Logger} Logger
 * @typedef {import('../../random/seed').NonDeterministicSeed} NonDeterministicSeed
 * @typedef {import('../../filesystem/deleter').FileDeleter} FileDeleter
 * @typedef {import('../../filesystem/copier').FileCopier} FileCopier
 * @typedef {import('../../filesystem/writer').FileWriter} FileWriter
 * @typedef {import('../../filesystem/appender').FileAppender} FileAppender
 * @typedef {import('../../filesystem/creator').FileCreator} FileCreator
 * @typedef {import('../../filesystem/checker').FileChecker} FileChecker
 * @typedef {import('../../subprocess/command').Command} Command
 * @typedef {import('../../event/structure').SerializedEvent} SerializedEvent
 * @typedef {import('../../sleeper').SleepCapability} SleepCapability
 * @typedef {import('../../generators').Interface} Interface
 * @typedef {import('../../filesystem/dirscanner').DirScanner} DirScanner
 * @typedef {import('../../temporary').Temporary} Temporary
 */

/**
 * @typedef {object} Capabilities
 * @property {Environment} environment - An environment instance.
 * @property {Logger} logger - A logger instance.
 * @property {NonDeterministicSeed} seed - A random number generator instance.
 * @property {FileDeleter} deleter - A file deleter instance.
 * @property {import('../../filesystem/mover').FileMover} mover - A file mover instance.
 * @property {FileCopier} copier - A file copier instance.
 * @property {FileWriter} writer - A file writer instance.
 * @property {FileAppender} appender - A file appender instance.
 * @property {FileCreator} creator - A directory creator instance.
 * @property {FileChecker} checker - A file checker instance.
 * @property {DirScanner} scanner - A directory scanner instance.
 * @property {Command} git - A command instance for Git operations.
 * @property {import('../../filesystem/reader').FileReader} reader - A file reader instance.
 * @property {import('../../datetime').Datetime} datetime - Datetime utilities.
 * @property {SleepCapability} sleeper - A sleeper instance for delays.
 * @property {Interface} interface - The incremental graph interface capability.
 * @property {Temporary} temporary - The temporary storage capability.
 * @property {import('../../level_database').LevelDatabase} levelDatabase - The Level database capability.
 * @property {import('../../grant_transport').GrantTransport} grantTransport - Calls to the grant store.
 * @property {import('../../media_library').MediaLibrary} mediaLibrary - The files this device holds.
 */

/**
 * Error thrown when file processing fails due to user input issues.
 * This should result in a 400 Bad Request response.
 */


/**
 * Creates an Express router for entry-related endpoints.
 *
 * @param {Capabilities} capabilities - An object containing the capabilities.
 * @returns {express.Router} - The configured router.
 */
function makeRouter(capabilities) {
    const uploadMiddleware = upload.makeUpload();
    const router = express.Router();

    /**
     * POST /entries - Create a new entry
     */
    router.post("/entries", async (req, res, next) => {
        // Generate a random request identifier and attach to req.query
        const reqId = randomRequestId(capabilities);
        req.query["request_identifier"] = reqId.identifier;

        // Call multer upload middleware for multiple files
        uploadMiddleware.array("files")(req, res, async (err) => {
            if (err) {
                capabilities.logger.logError(
                    {
                        request_identifier: reqId.identifier,
                        error: err.message,
                        error_name: err.name,
                        error_code: err.code,
                        error_stack: err.stack,
                        client_ip: req.ip
                    },
                    "File upload middleware error during entry creation"
                );
                return next(err);
            }
            try {
                // Store all uploaded file buffers atomically in a single LevelDB batch.
                // Either all blobs are stored or none, preventing partial leaks.
                /** @type {Express.Multer.File[]} */
                const files = Array.isArray(req.files)
                    ? req.files
                    : (req.files && req.files['files']) || [];
                const blobs = files.map((f) => ({ filename: f.originalname, data: f.buffer }));
                await capabilities.temporary.storeBlobsAndMarkDone(reqId, blobs);
                await handleEntryPost(req, res, capabilities, reqId);
            } catch (error) {
                // Invalid filename from user input → 400 Bad Request.
                if (isFilenameValidationError(error)) {
                    capabilities.logger.logInfo(
                        {
                            request_identifier: reqId.identifier,
                            error: error instanceof Error ? error.message : String(error),
                            client_ip: req.ip
                        },
                        "Entry creation failed - invalid filename"
                    );
                    if (!res.headersSent) {
                        return res.status(400).json({ error: "Invalid filename in upload" });
                    }
                    return;
                }
                capabilities.logger.logError(
                    {
                        request_identifier: reqId.identifier,
                        error: error instanceof Error ? error.message : String(error),
                        error_name: error instanceof Error ? error.name : "Unknown",
                        error_stack: error instanceof Error ? error.stack : undefined,
                        client_ip: req.ip
                    },
                    "Unhandled error during entry creation"
                );
                next(error);
            }
        });
    });

    /**
     * GET /entries - List entries with pagination
     */
    router.get("/entries", async (req, res) => {
        // Generate request ID for tracking
        const reqId = randomRequestId(capabilities);

        try {
            await handleEntriesGet(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    query: req.query
                },
                "Unhandled error during entries list request"
            );
            // Let handleEntriesGet handle the response if it hasn't been sent yet
            if (!res.headersSent) {
                res.status(500).json({
                    error: "Internal server error",
                });
            }
        }
    });

    /**
     * DELETE /entries - Delete an entry by id
     */
    router.delete("/entries", async (req, res) => {
        const reqId = randomRequestId(capabilities);

        try {
            await handleEntryDelete(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    query: req.query,
                },
                "Unhandled error during entry delete request",
            );
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        }
    });

    /**
     * POST /entries/restore - Restore a deleted entry by id
     */
    router.post("/entries/restore", async (req, res) => {
        const reqId = randomRequestId(capabilities);

        try {
            await handleEntryRestore(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    query: req.query,
                },
                "Unhandled error during entry restore request",
            );
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        }
    });

    /**
     * GET /entries/:id/assets - Get the list of asset files associated with an entry
     */
    router.get("/entries/:id/assets", async (req, res) => {
        const reqId = randomRequestId(capabilities);

        try {
            await handleEntryAssets(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    entry_id: req.params.id,
                },
                "Unhandled error during entry assets request",
            );
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        }
    });

    /**
     * GET /entries/:id/additional-properties - Get computed additional properties for an entry
     */
    router.get("/entries/:id/additional-properties", async (req, res) => {
        const reqId = randomRequestId(capabilities);

        try {
            await handleAdditionalProperties(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    entry_id: req.params.id,
                },
                "Unhandled error during additional-properties request",
            );
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        }
    });

    /**
     * GET /entries/:id - Get a single entry by id
     */
    router.get("/entries/:id", async (req, res) => {
        const reqId = randomRequestId(capabilities);

        try {
            await handleEntryGetById(req, res, capabilities, reqId);
        } catch (error) {
            if (answerNeedsVauPlace(res, error) || answerStorageFull(res, error)) {
                return;
            }
            capabilities.logger.logError(
                {
                    request_identifier: reqId.identifier,
                    error: error instanceof Error ? error.message : String(error),
                    error_name: error instanceof Error ? error.name : "Unknown",
                    error_stack: error instanceof Error ? error.stack : undefined,
                    client_ip: req.ip,
                    entry_id: req.params.id,
                },
                "Unhandled error during single entry fetch request",
            );
            if (!res.headersSent) {
                res.status(500).json({ error: "Internal server error" });
            }
        }
    });

    return router;
}
/**

 * @typedef {object} EntryCreateResponse
 * @property {boolean} success - Whether the entry was created successfully
 * @property {SerializedEvent} entry - The created entry in serialized format
 */

/**
 * @typedef {object} EntryCreateErrorResponse
 * @property {string} error - Error message
 */

/**
 * @typedef {object} EntriesListResponse
 * @property {Array<SerializedEvent>} results - Array of entries in serialized format
 * @property {string|null} next - URL for the next page of results, or null if no more results
 */

/**
 * @typedef {object} EntriesListErrorResponse
 * @property {string} error - Error message
 */

module.exports = { makeRouter };
