import { API_BASE_URL } from "../api_base_url.js";
import { logger } from "../DescriptionEntry/logger.js";
import { makeEntry } from "../DescriptionEntry/entry.js";

/**
 * @typedef {import('../DescriptionEntry/entry.js').Entry} Entry
 */

/**
 * Safely parses an array of unknown values into Entry objects.
 * @param {unknown} results
 * @returns {Entry[]}
 */
function parseEntries(results) {
    if (!Array.isArray(results)) return [];
    /** @type {Entry[]} */
    const valid = [];
    for (const item of results) {
        const entry = makeEntry(item);
        valid.push(entry);
    }
    return valid;
}

/**
 * What a read answers when the server keeps the data on vau.place only and vau.place
 * cannot be reached now: the words the page shows, and it asks again once the browser
 * is online.
 * @typedef {{ needsVauPlace: string }} NeedsVauPlace
 */

/** The message a page shows while it waits for vau.place. */
export const NEEDS_VAU_PLACE_TEXT = "This needs vau.place, which cannot be reached now. It loads again once you are online.";

/**
 * @param {unknown} value
 * @returns {value is NeedsVauPlace}
 */
export function isNeedsVauPlace(value) {
    return value !== null && typeof value === "object" && "needsVauPlace" in value && typeof value.needsVauPlace === "string";
}

/**
 * The words to show when a response says the request needs vau.place, `undefined`
 * otherwise: the server's own when it marks them so (an update that needs vau.place
 * once, `docs/specs/skrynia-local-storage-limit.md`), else `NEEDS_VAU_PLACE_TEXT`.
 * @param {Response} response
 * @returns {Promise<string | undefined>}
 */
async function needsVauPlaceText(response) {
    if (response.status !== 503) return undefined;
    const data = await response.json().catch(() => null);
    if (data === null || typeof data !== "object" || data.needsVauPlace !== true) return undefined;
    return data.ownWords === true && typeof data.error === "string" ? data.error : NEEDS_VAU_PLACE_TEXT;
}

/**
 * The engine's own plain words when a response says this browser's storage is full
 * (507 with `storageFull`, `docs/specs/skrynia-browser-runtime.md`, "Storage full"),
 * `undefined` otherwise.
 * @param {Response} response
 * @returns {Promise<string | undefined>}
 */
async function storageFullText(response) {
    if (response.status !== 507) return undefined;
    const data = await response.json().catch(() => null);
    if (data === null || typeof data !== "object" || data.storageFull !== true || typeof data.error !== "string") return undefined;
    return data.error;
}

/** The number of entries on one page of search results. */
export const PAGE_SIZE = 50;

/**
 * Searches entries using a regex pattern.
 * @param {string} pattern - The regex pattern to search for.
 * @param {number} [page=1] - Page number (1-based).
 * @param {number} [limit=50] - Maximum number of results per page.
 * @returns {Promise<{results: Entry[], hasMore: boolean, error?: string, needsVauPlace?: boolean}>}
 */
export async function searchEntries(pattern, page = 1, limit = PAGE_SIZE) {
    return await fetchEntriesPage(pattern, page, limit, false);
}

/**
 * Searches the deleted entries using a regex pattern.
 * @param {string} pattern - The regex pattern to search for.
 * @param {number} [page=1] - Page number (1-based).
 * @param {number} [limit=50] - Maximum number of results per page.
 * @returns {Promise<{results: Entry[], hasMore: boolean, error?: string, needsVauPlace?: boolean}>}
 */
export async function searchDeletedEntries(pattern, page = 1, limit = PAGE_SIZE) {
    return await fetchEntriesPage(pattern, page, limit, true);
}

/**
 * Fetches pages 1 to `pages` of the deleted entries again, one page at a time.
 *
 * Used after a restore, so the list and the next "Load more" page line up
 * with what the server now holds. Pages are fetched one by one because the
 * server caps the page size.
 * @param {string} pattern
 * @param {number} pages
 * @returns {Promise<{results: Entry[], hasMore: boolean, error?: string}>}
 */
export async function reloadDeletedPages(pattern, pages) {
    /** @type {Entry[]} */
    const results = [];
    let hasMore = false;
    for (let page = 1; page <= pages; page++) {
        const fetched = await searchDeletedEntries(pattern, page);
        if (fetched.error !== undefined) {
            return { results: [], hasMore: false, error: fetched.error };
        }
        results.push(...fetched.results);
        hasMore = fetched.hasMore;
        if (!hasMore) break;
    }
    return { results, hasMore };
}

/**
 * @param {string} pattern
 * @param {number} page
 * @param {number} limit
 * @param {boolean} deleted - List the deleted entries instead of the shown ones.
 * @returns {Promise<{results: Entry[], hasMore: boolean, error?: string, needsVauPlace?: boolean}>}
 */
async function fetchEntriesPage(pattern, page, limit, deleted) {
    try {
        const searchParam = pattern.trim() !== "" ? `&search=${encodeURIComponent(pattern)}` : "";
        const deletedParam = deleted ? "&deleted=true" : "";
        const url = `${API_BASE_URL}/entries?page=${page}&limit=${limit}&order=dateDescending${searchParam}${deletedParam}`;
        const response = await fetch(url);

        if (response.status === 400) {
            const data = await response.json();
            return { results: [], hasMore: false, error: data.error || "Invalid search pattern" };
        }

        if (response.ok) {
            const data = await response.json();
            return { results: parseEntries(data.results), hasMore: data.next != null };
        }

        const waitText = await needsVauPlaceText(response);
        if (waitText !== undefined) {
            return { results: [], hasMore: false, error: waitText, needsVauPlace: true };
        }

        const fullText = await storageFullText(response);
        if (fullText !== undefined) {
            return { results: [], hasMore: false, error: fullText };
        }

        logger.warn("Failed to search entries:", response.status);
        return { results: [], hasMore: false, error: "Failed to fetch results" };
    } catch (error) {
        logger.error("Error searching entries:", error);
        return { results: [], hasMore: false, error: "Network error" };
    }
}

/**
 * @typedef {object} BasicContextItem
 * @property {string} id - The id of the context event.
 * @property {string} input - The input field of the context event.
 * @property {string} date - The date of the context event.
 */

/**
 * @typedef {object} AdditionalProperties
 * @property {number} [calories] - Estimated calorie count; absent when 0 or unknown.
 * @property {string} [transcription] - Transcription text; absent when unavailable.
 * @property {BasicContextItem[]} [basic_context] - Input and date fields from the basic context events.
 * @property {Object<string, string>} [errors] - Per-property error messages; absent when no errors.
 */

/**
 * @typedef {'calories' | 'transcription' | 'basic_context'} AdditionalPropertyName
 */

/**
 * @typedef {'image'|'audio'|'other'} MediaType
 */

/**
 * @typedef {object} AssetInfo
 * @property {string} filename - The filename of the asset.
 * @property {string} url - The URL path to the asset (relative to API base, e.g. "/assets/...").
 * @property {MediaType} mediaType - The media type of the asset.
 */

/**
 * Fetches computed additional properties for an entry (e.g. calories).
 * Triggers the incremental graph pull on the server side.
 * @param {string} id - The entry id.
 * @param {AdditionalPropertyName} [propertyName] - Specific property to fetch.
 * @returns {Promise<AdditionalProperties>}
 */
export async function fetchAdditionalProperties(id, propertyName) {
    try {
        const propertyParam = propertyName === undefined
            ? ""
            : `?property=${encodeURIComponent(propertyName)}`;
        const response = await fetch(
            `${API_BASE_URL}/entries/${encodeURIComponent(id)}/additional-properties${propertyParam}`,
        );

        if (response.ok) {
            const data = await response.json();
            return data;
        }

        logger.warn("Failed to fetch additional properties:", response.status);
        return {};
    } catch (error) {
        logger.error("Error fetching additional properties:", error);
        return {};
    }
}

/**
 * Fetches a single entry by its id.
 * @param {string} id - The entry id.
 * @returns {Promise<Entry|null|NeedsVauPlace>} - `NeedsVauPlace` when the entry is kept on vau.place only and it cannot be reached now.
 */
export async function fetchEntryById(id) {
    try {
        const response = await fetch(`${API_BASE_URL}/entries/${encodeURIComponent(id)}`);

        if (response.ok) {
            const data = await response.json();
            return makeEntry(data.entry);
        }

        const waitText = await needsVauPlaceText(response);
        if (waitText !== undefined) {
            return { needsVauPlace: waitText };
        }

        logger.warn("Failed to fetch entry by id:", response.status);
        return null;
    } catch (error) {
        logger.error("Error fetching entry by id:", error);
        return null;
    }
}

/**
 * Fetches the asset files associated with an entry.
 * @param {string} id - The entry id.
 * @returns {Promise<AssetInfo[]>}
 */
export async function fetchEntryAssets(id) {
    try {
        const response = await fetch(
            `${API_BASE_URL}/entries/${encodeURIComponent(id)}/assets`,
        );

        if (response.ok) {
            const data = await response.json();
            if (Array.isArray(data.assets)) {
                return data.assets;
            }
            return [];
        }

        logger.warn("Failed to fetch entry assets:", response.status);
        return [];
    } catch (error) {
        logger.error("Error fetching entry assets:", error);
        return [];
    }
}

/**
 * Deletes an entry by its id.
 *
 * The server answers 404 when the entry is already deleted or does not
 * exist. Either way the entry is no longer shown, so that counts as success.
 * @param {string} id - The entry id.
 * @returns {Promise<boolean>} True once the entry is not shown, false on failure.
 */
export async function deleteEntryById(id) {
    try {
        const response = await fetch(`${API_BASE_URL}/entries?id=${encodeURIComponent(id)}`, {
            method: "DELETE",
        });

        if (response.ok || response.status === 404) {
            return true;
        }

        logger.warn("Failed to delete entry:", response.status);
        return false;
    } catch (error) {
        logger.error("Error deleting entry:", error);
        return false;
    }
}

/**
 * Restores a deleted entry by its id, so it shows again.
 * @param {string} id - The entry id.
 * @returns {Promise<boolean>} True on success, false on failure.
 */
export async function restoreEntryById(id) {
    try {
        const response = await fetch(`${API_BASE_URL}/entries/restore?id=${encodeURIComponent(id)}`, {
            method: "POST",
        });

        if (response.ok) {
            return true;
        }

        logger.warn("Failed to restore entry:", response.status);
        return false;
    } catch (error) {
        logger.error("Error restoring entry:", error);
        return false;
    }
}
