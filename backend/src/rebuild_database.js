/**
 * The `volodyslav rebuild-database` command.
 *
 * Rebuilds the local database's graph data and derived indexes from its own Journal
 * (`docs/specs/database-lifecycle.md` §11). Run it while the server is stopped: the
 * server holds the database open, and the command then fails to open it.
 */

const { rebuildProjection } = require("./generators");

/** @typedef {import('./capabilities/root').Capabilities} Capabilities */

/**
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function rebuildDatabase(capabilities) {
    await capabilities.logger.setup();
    await capabilities.environment.ensureEnvironmentIsInitialized(capabilities.environment);
    const result = await rebuildProjection(capabilities);
    capabilities.logger.printf(
        `Rebuilt ${result.nodes} node(s) from ${result.records} Journal record(s); replica ${result.replica} is now active.`
    );
}

/**
 * @param {Capabilities} capabilities
 * @returns {() => Promise<void>}
 */
function rebuildDatabaseCommand(capabilities) {
    return () => rebuildDatabase(capabilities);
}

module.exports = {
    rebuildDatabase,
    rebuildDatabaseCommand,
};
