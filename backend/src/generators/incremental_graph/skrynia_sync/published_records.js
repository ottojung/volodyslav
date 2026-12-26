/**
 * Rebuilding a dropped run of Journal rows from this device's published segments, when
 * its cache object is missing or damaged (`docs/specs/skrynia-local-storage-limit.md`,
 * "When things go wrong").
 *
 * A run is dropped only when a sealed segment or page of this device's confirmed
 * layout covers it, at the version of the replica that holds it, and a later publish
 * keeps covering it. So its records are read, one coordinate at a time, from whatever
 * state this device has published last, through the same reader sync uses for a peer
 * (`peer_reader.js`), and packed as the drop packed them. The published bytes are
 * trusted only when the packed rows hash to the range stub's hash; a published state at
 * another database version may hold other bytes at the same coordinates, and the run
 * then counts as lost.
 */

const skrynia = require('../../../skrynia');
const { packJournalRows, recordKeyText } = require('../journal_store');
const { isSegmentMissingError, makePeerReader } = require('./peer_reader');
const { isStoreIntegrityError } = require('./errors');

/** @typedef {import('../../../skrynia').GrantClient} GrantClient */
/** @typedef {import('../../../skrynia').TransportSettings} TransportSettings */
/** @typedef {import('../../../skrynia').PublishedRecord} PublishedRecord */
/** @typedef {import('../journal_store').JournalItemRange} JournalItemRange */

/**
 * The packed rows of `range`, read from the state `record` publishes, or `undefined`
 * when that state does not hold them as they were dropped (not published, a segment
 * gone or damaged, or other bytes that do not hash to `sha256`). A failure to reach
 * vau.place passes through: it says nothing about whether the run can come back.
 * @param {GrantClient} client
 * @param {TransportSettings} settings
 * @param {PublishedRecord | undefined} record - This device's last confirmed published state.
 * @param {JournalItemRange} range
 * @param {string} sha256 - The range stub's hash.
 * @returns {Promise<string | undefined>}
 */
async function rangeFromPublished(client, settings, record, range, sha256) {
    if (record === undefined || range.to < range.from) return undefined;
    const bytes = skrynia.utf8(record.stateText);
    const state = skrynia.parseDeviceState(bytes);
    const reader = makePeerReader(client, settings.root, { device: settings.device, state, sha: skrynia.sha256Hex(bytes) });
    /** @type {Array<{ key: string, text: string }>} */
    const rows = [];
    for (let sequence = range.from; sequence <= range.to; sequence += BigInt(1)) {
        const key = recordKeyText(range.author, sequence);
        /** @type {Array<unknown>} */
        let found;
        try {
            found = await reader.held.readValues([{ sublevel: 'journal', key }]);
        } catch (error) {
            if (isSegmentMissingError(error) || isStoreIntegrityError(error)) return undefined;
            throw error;
        }
        const text = found[0];
        if (text === undefined) return undefined;
        rows.push({ key, text: String(text) });
    }
    const packed = packJournalRows(rows);
    return skrynia.sha256Hex(skrynia.utf8(packed)) === sha256 ? packed : undefined;
}

module.exports = {
    rangeFromPublished,
};
