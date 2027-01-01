/**
 * The names of an entry's files that vau.place holds.
 */

const { skryniaSync } = require("../../generators");

/** @typedef {import('./assets').Capabilities} Capabilities */

/**
 * The names of the files the store holds for the entry, on the Skrynia transport; none
 * on any other, or when the store cannot be reached. This device may not hold them: they
 * are downloaded when first opened (`docs/specs/skrynia-media.md`).
 * @param {Capabilities} capabilities
 * @param {import('../../event/structure').Event} entry
 * @returns {Promise<Array<string>>}
 */
async function storedFilenames(capabilities, entry) {
    if (!await skryniaSync.isSkryniaTransportSelected(capabilities)) return [];
    const month = `${entry.date.year}-${entry.date.month.toString().padStart(2, "0")}`;
    const day = entry.date.day.toString().padStart(2, "0");
    try {
        return await skryniaSync.storedEventMedia(capabilities, { month, day, eventId: entry.id.identifier });
    } catch (error) {
        capabilities.logger.logWarning({ entry_id: entry.id.identifier, error }, "Could not list the entry's files on vau.place");
        return [];
    }
}

module.exports = { storedFilenames };
