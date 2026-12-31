
const { Level } = require('level');

/**
 * @typedef {import('../filesystem').checker.ExistingFile} ExistingFile
 */

/**
 * @template K, V
 * @param {string} databasePath 
 * @returns {Level<K, V>}
 */
function initialize(databasePath) {
    return new Level(databasePath, { valueEncoding: 'json' });
}

/**
 * @returns {LevelDatabase}
 */
function make() {
    return {
        initialize,
        databaseKind: 'node',
    };
}

/**
 * Which kind of root database the Level databases this capability opens hold. A
 * `browser` database keeps large value rows in a shared blob table and counts its
 * stored bytes (`docs/specs/skrynia-local-storage-limit.md`); a `node` database stores
 * every row inline and counts nothing. Only the browser host opens `browser` databases.
 * @typedef {'node' | 'browser'} DatabaseKind
 */

/**
 * @typedef {object} LevelDatabase
 * @property {<K,V>(databasePath: string) => Level<K, V>} initialize
 * @property {DatabaseKind} databaseKind
 */

module.exports = {
    make,
};
