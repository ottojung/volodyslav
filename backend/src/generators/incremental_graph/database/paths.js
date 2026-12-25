/**
 * Where a device keeps its live database and its checkpoints, relative to
 * `workingDirectory()`.
 */

/**
 * The git repository that stores the rendered database snapshot.
 * @type {string}
 */
const CHECKPOINT_WORKING_PATH = "generators-database";

/**
 * Subdirectory name inside `CHECKPOINT_WORKING_PATH` where the rendered
 * filesystem snapshot is written and tracked by git.
 * @type {string}
 */
const DATABASE_SUBPATH = "rendered";

/**
 * The live LevelDB directory.
 * @type {string}
 */
const LIVE_DATABASE_WORKING_PATH = "generators-leveldb";

module.exports = {
    CHECKPOINT_WORKING_PATH,
    DATABASE_SUBPATH,
    LIVE_DATABASE_WORKING_PATH,
};
