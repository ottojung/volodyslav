/**
 * Recognize a database or checkpoint which holds another device's Journal.
 *
 * The pre-Journal release does not know the Journal. When a device still ran it and was
 * reset to a device which already ran a Journal release, it copied the other's database
 * with its Journal, and wrote its own fingerprint into the copy. Nobody can continue such
 * a database: under its own fingerprint it lacks its records, and under the Journal's
 * writer the two devices would write different records at the same record ids.
 */

const { isJournalText, journalTextToString } = require('./database');
const { JOURNAL_STATE_KEY } = require('./journal_store');

/** @typedef {import('./database/root_database').SchemaStorage} SchemaStorage */

class JournalOfAnotherDeviceError extends Error {
    constructor() {
        super(
            "This device's database holds the Journal of another device, so it cannot be " +
            "used, and nothing was changed. This happens when a device which still ran the " +
            "previous release was reset to a device which already ran this one. To go on, " +
            "stop the server, move the generators-leveldb directory away and start the server: " +
            "this device then starts empty, as a new one, and a synchronization brings it " +
            "what the other devices hold. Entries which only this device had stay in the Git " +
            "history of its branch of the generators repository, if it had synchronized them, " +
            "and nowhere else."
        );
        this.name = "JournalOfAnotherDeviceError";
    }
}

/**
 * @param {unknown} object
 * @returns {object is JournalOfAnotherDeviceError}
 */
function isJournalOfAnotherDeviceError(object) {
    return object instanceof JournalOfAnotherDeviceError;
}

/**
 * Whether a committed writer state names another writer than the database's fingerprint.
 *
 * @param {unknown} writerState - The parsed `state` entry of a Journal.
 * @param {unknown} fingerprint
 * @returns {boolean}
 */
function namesAnotherWriter(writerState, fingerprint) {
    return typeof writerState === 'object' && writerState !== null && 'localWriter' in writerState &&
        writerState.localWriter !== fingerprint;
}

/**
 * Refuse a database whose Journal was written by another device.
 *
 * @param {SchemaStorage} storage - The active replica, which holds a Journal.
 * @param {string} fingerprint
 * @returns {Promise<void>}
 * @throws {JournalOfAnotherDeviceError}
 */
async function refuseJournalOfAnotherDevice(storage, fingerprint) {
    const state = await storage.journal.get(JOURNAL_STATE_KEY);
    if (isJournalText(state) && namesAnotherWriter(JSON.parse(journalTextToString(state)), fingerprint)) {
        throw new JournalOfAnotherDeviceError();
    }
}

module.exports = {
    isJournalOfAnotherDeviceError,
    namesAnotherWriter,
    refuseJournalOfAnotherDevice,
};
