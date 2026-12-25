/**
 * Recognize a live directory which holds no database.
 */

const { getRootDatabase } = require('./get_root_database');

/**
 * Whether the live directory holds nothing: it is empty, it was damaged so that LevelDB
 * opens it as a new database, or its creation was interrupted. Every startup which ends
 * stores a version, so a database which was ever used has one.
 *
 * Such a directory says no more than an absent one. Going on with it as it is would make
 * a device whose database was lost start empty without a word, and its next
 * synchronization would publish the empty database in place of the saved one. A database
 * which lost its version but holds anything else is damaged, not empty.
 *
 * @param {import('./get_root_database').DatabaseCapabilities} capabilities
 * @returns {Promise<boolean>}
 */
async function liveDatabaseIsEmpty(capabilities) {
    const database = await getRootDatabase(capabilities);
    try {
        if (await database.getGlobalVersion() !== undefined) {
            return false;
        }
        const { values, journal } = database.getSchemaStorage();
        for (const sublevel of [values, journal]) {
            for await (const key of sublevel.keys()) {
                return key === undefined;
            }
        }
        return true;
    } finally {
        await database.close();
    }
}

module.exports = { liveDatabaseIsEmpty };
