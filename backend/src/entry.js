const { transaction } = require("./event_log_storage");
const event = require("./event");
const eventId = event.id;
const asset = event.asset;
const { getParsed } = require("./event");
const creatorMake = require("./creator");
const { setZone } = require("./datetime");

/**
 * The graph values saving an entry (`POST /entries`) reads whole, besides the merge
 * nodes' (the entry list and the deleted list): the input's shortcuts are applied with
 * the config (`event/from_input.js`, `applyShortcuts`). A browser keeps these values on
 * the device whatever its storage limit, so that an entry can be saved offline
 * (`docs/specs/skrynia-local-storage-limit.md`, "Saving an entry never needs a dropped
 * value"). A read added to the save is added here.
 * @type {ReadonlyArray<{ head: string, args: Array<never> }>}
 */
const ENTRY_SAVE_READS = Object.freeze([{ head: "config", args: [] }]);

/**
 * Error thrown when entry data validation fails due to user input issues.
 * This should result in a 400 Bad Request response.
 */
class EntryValidationError extends Error {
    /**
     * @param {string} message - The validation error message
     */
    constructor(message) {
        super(message);
        this.name = "EntryValidationError";
    }
}

/**
 * Factory for EntryValidationError.
 * @param {string} message - The validation error message
 * @returns {EntryValidationError}
 */
function makeEntryValidationError(message) {
    return new EntryValidationError(message);
}

/**
 * Type guard for EntryValidationError.
 * @param {unknown} object
 * @returns {object is EntryValidationError}
 */
function isEntryValidationError(object) {
    return object instanceof EntryValidationError;
}

/** @typedef {import('./event/asset').Asset} Asset */
/** @typedef {import('./random/seed').NonDeterministicSeed} NonDeterministicSeed */
/** @typedef {import('./filesystem/deleter').FileDeleter} FileDeleter */
/** @typedef {import('./filesystem/copier').FileCopier} FileCopier */
/** @typedef {import('./filesystem/writer').FileWriter} FileWriter */
/** @typedef {import('./filesystem/appender').FileAppender} FileAppender */
/** @typedef {import('./filesystem/creator').FileCreator} FileCreator */
/** @typedef {import('./filesystem/file_ref').FileRef} FileRef */
/** @typedef {import('./filesystem/checker').FileChecker} FileChecker */
/** @typedef {import('./subprocess/command').Command} Command */
/** @typedef {import('./environment').Environment} Environment */
/** @typedef {import('./logger').Logger} Logger */
/** @typedef {import('./sleeper').SleepCapability} SleepCapability */
/** @typedef {import('./generators').Interface} Interface */

/**
 * @typedef {object} Capabilities
 * @property {NonDeterministicSeed} seed - A random number generator instance.
 * @property {FileDeleter} deleter - A file deleter instance.
 * @property {import('./filesystem/mover').FileMover} mover - A file mover instance.
 * @property {FileCopier} copier - A file copier instance.
 * @property {FileWriter} writer - A file writer instance.
 * @property {FileAppender} appender - A file appender instance.
 * @property {FileCreator} creator - A directory creator instance.
 * @property {FileChecker} checker - A file checker instance.
 * @property {Command} git - A command instance for Git operations.
 * @property {Environment} environment - An environment instance.
 * @property {Logger} logger - A logger instance.
 * @property {import('./filesystem/reader').FileReader} reader - A file reader instance.
 * @property {import('./datetime').Datetime} datetime - Datetime utilities.
 * @property {SleepCapability} sleeper - A sleeper instance for delays.
 * @property {Interface} interface - The incremental graph interface capability.
 */

/**
 * @typedef {object} EntryData
 * @property {string} original - The original, raw input for the event
 * @property {string} input - The processed input for the event
 * @property {string} [clientTimezone] - Optional IANA timezone name from the client (e.g. "Europe/Kyiv").
 */

/**
 * Creates a new entry in the event log.
 *
 * @param {Capabilities} capabilities - An object containing the capabilities.
 * @param {EntryData} entryData - The entry data from the HTTP request.
 * @param {FileRef[]} [files] - Optional file attachments.
 * @returns {Promise<import('./event/structure').Event>} - The created event.
 */
async function createEntry(capabilities, entryData, files = []) {
    const creator = await creatorMake(capabilities);
    const id = eventId.make(capabilities);
    const serverDate = capabilities.datetime.now();
    const date = entryData.clientTimezone
        ? setZone(serverDate, entryData.clientTimezone)
        : serverDate;

    /** @type {import('./event/structure').Event} */
    const event = {
        id,
        date,
        original: entryData.original,
        input: entryData.input,
        creator,
    };

    const assets = files.map((file) => asset.make(event, file));

    await transaction(capabilities, async (eventLogStorage) => {
        eventLogStorage.addEntry(event, assets);
    });

    const parsed = getParsed(event);
    capabilities.logger.logInfo(
        {
            eventId: eventId.toString(event.id),
            type: parsed.type,
            fileCount: files.length,
        },
        `Entry created: ${parsed.type} with ${files.length} file(s)`
    );

    return event;
}

/**
 * @typedef {object} PaginationParams
 * @property {number} page - The current page number (1-based)
 * @property {number} limit - The number of items per page
 * @property {'dateAscending'|'dateDescending'} [order] - The order to sort entries by date
 * @property {string} [search] - Optional regex to filter entries by type or description
 * @property {boolean} [deleted] - List deleted entries instead of the shown ones
 */

/**
 * @typedef {object} PaginationResult
 * @property {import('./event/structure').Event[]} results - The paginated entries (Event structures)
 * @property {boolean} hasMore - Whether there are more pages available
 * @property {number} page - Current page number
 * @property {number} limit - Items per page
 * @property {'dateAscending'|'dateDescending'} order - The order entries were sorted by
 */

/**
 * The deleted entries, sorted by date in `order`.
 *
 * Deleted entries are few, so this reads the whole entry list and keeps the
 * deleted ones rather than keeping a sorted list of them in the graph.
 *
 * @param {Capabilities} capabilities
 * @param {'dateAscending'|'dateDescending'} order
 * @returns {AsyncGenerator<import('./event/structure').Event>}
 */
async function* sortedDeletedEntries(capabilities, order) {
    const deletedIds = new Set(await capabilities.interface.getDeletedEntryIds());
    if (deletedIds.size === 0) {
        return;
    }
    const all = await capabilities.interface.getAllEvents();
    const deletedEntries = all.filter((entry) => deletedIds.has(entry.id.identifier));
    deletedEntries.sort((a, b) => {
        const difference = a.date.toMillis() - b.date.toMillis();
        return order === 'dateAscending' ? difference : -difference;
    });
    yield* deletedEntries;
}

/**
 * Retrieves entries from the event log with pagination support.
 *
 * @param {Capabilities} capabilities - An object containing the capabilities.
 * @param {PaginationParams} pagination - Pagination parameters.
 * @returns {Promise<PaginationResult>} - The paginated entries result.
 */
async function getEntries(capabilities, pagination) {
    const { page, limit, order = 'dateDescending', search, deleted = false } = pagination;

    if (!Number.isInteger(page) || page < 1) {
        throw new EntryValidationError('page must be a positive integer');
    }
    if (!Number.isInteger(limit) || limit < 1) {
        throw new EntryValidationError('limit must be a positive integer');
    }
    if (!['dateAscending', 'dateDescending'].includes(order)) {
        throw new EntryValidationError('order must be either "dateAscending" or "dateDescending"');
    }

    /** @type {RegExp|null} */
    let searchRegex = null;
    if (search !== undefined && search !== '') {
        try {
            searchRegex = new RegExp(search, 'i');
        } catch {
            throw new EntryValidationError('search must be a valid regular expression');
        }
    }

    // ── Lazy iteration over sorted events ─────────────────────────────────────
    // The iterator reads each entry only when it is asked for the next one, so a
    // page near the start does not read the whole list.
    const entriesToSkip = (page - 1) * limit;
    let skipped = 0;

    /** @type {import('./event/structure').Event[]} */
    const results = [];

    const entries = deleted
        ? sortedDeletedEntries(capabilities, order)
        : capabilities.interface.getSortedEvents(order);

    for await (const entry of entries) {
        if (searchRegex !== null) {
            const { type: entryType, description: entryDescription } = getParsed(entry);
            if (!searchRegex.test(entryType) && !searchRegex.test(entryDescription)) {
                continue;
            }
        }

        if (skipped < entriesToSkip) {
            skipped++;
            continue;
        }

        results.push(entry);
        // Collect one extra entry to cheaply detect whether a next page exists.
        if (results.length >= limit + 1) {
            break;
        }
    }

    const hasMore = results.length > limit;
    if (hasMore) {
        results.pop();
    }

    capabilities.logger.logDebug(
        {
            page,
            limit,
            order,
            resultCount: results.length,
            hasMore,
        },
        `Retrieved entries: page ${page}, ${results.length} entries, order: ${order}`
    );

    return {
        results,
        hasMore,
        page,
        limit,
        order,
    };
}

/**
 * Deletes an entry from the event log by its id.
 *
 * @param {Capabilities} capabilities - The capabilities to use.
 * @param {import('./event/id').EventId} id - Identifier of the entry to delete.
 * @returns {Promise<void>} - Resolves when deletion is complete.
 */
async function deleteEntry(capabilities, id) {
    await transaction(capabilities, async (storage) => {
        storage.deleteEntry(id);
    });

    capabilities.logger.logInfo(
        { eventId: id },
        'Entry deleted'
    );
}

/**
 * Restores a deleted entry, so it shows again.
 *
 * @param {Capabilities} capabilities - The capabilities to use.
 * @param {import('./event/id').EventId} id - Identifier of the deleted entry.
 * @returns {Promise<void>} - Resolves when the restoration is complete.
 */
async function restoreEntry(capabilities, id) {
    await transaction(capabilities, async (storage) => {
        storage.restoreEntry(id);
    });

    capabilities.logger.logInfo(
        { eventId: id },
        'Entry restored'
    );
}

/**
 * Retrieves a single entry from the event log by its id.
 *
 * @param {Capabilities} capabilities - An object containing the capabilities.
 * @param {string} id - The identifier of the entry to retrieve.
 * @returns {Promise<import('./event/structure').Event|null>} - The entry, or null if not found or deleted.
 */
async function getEntryById(capabilities, id) {
    const deletedIds = await capabilities.interface.getDeletedEntryIds();
    if (deletedIds.includes(id)) {
        return null;
    }
    return await capabilities.interface.getEvent(id);
}

module.exports = {
    ENTRY_SAVE_READS,
    createEntry,
    getEntries,
    getEntryById,
    deleteEntry,
    restoreEntry,
    makeEntryValidationError,
    isEntryValidationError,
};
