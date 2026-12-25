/**
 * Shared constants for the incremental-graph database.
 */

/**
 * Maximum number of LevelDB batch operations per single db.batch() call.
 * Keeping individual batches bounded prevents memory spikes during large
 * restores, replica copies, hostname imports, and merge writes.
 *
 * @type {number}
 */
const RAW_BATCH_CHUNK_SIZE = 500;

/**
 * Length of value text after which a streaming copy writes its batch although fewer than
 * `RAW_BATCH_CHUNK_SIZE` operations are queued. One value can be megabytes long, so a
 * number of operations alone does not bound what a batch holds.
 *
 * @type {number}
 */
const RAW_BATCH_TEXT_LENGTH = 8 * 1024 * 1024;

module.exports = { RAW_BATCH_CHUNK_SIZE, RAW_BATCH_TEXT_LENGTH };
