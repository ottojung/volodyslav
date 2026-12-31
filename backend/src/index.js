const { gentleCall } = require("./gentlewrap");
const { start } = require("./server");
const { rebuildDatabaseCommand } = require("./rebuild_database");
const skryniaCommands = require("./skrynia_commands");
const commander = require("commander");
const runtimeIdentifier = require("./runtime_identifier");
const root = require("./capabilities");

/**
 * @typedef {import('./capabilities/root').Capabilities} Capabilities
 */

/**
 * @param {Capabilities} capabilities
 */
async function printVersion(capabilities) {
    const { version } = await runtimeIdentifier(capabilities);
    capabilities.logger.printf(version);
}

/**
 * @param {Capabilities} capabilities
 */
async function entryTyped(capabilities) {
    const program = new commander.Command();

    program.name("volodyslav").description("Volodyslav Media Service CLI");

    program
        .option("-v, --version", "Display the version")
        .argument("[cmd]", "Command to execute")
        .action(async (cmd, options) => {
            if (options.version) {
                await printVersion(capabilities);
                capabilities.exiter.exit(0);
            }
            if (cmd) {
                capabilities.logger.logError({ cmd }, `Unknown command ${JSON.stringify(cmd)}`);
                program.help({ error: true });
            } else {
                program.outputHelp();
            }
        });

    program
        .command("start")
        .description("Start the server")
        .action(start(capabilities));

    program
        .command("rebuild-database")
        .description("Rebuild the local database's graph data from its journal (run with the server stopped)")
        .action(rebuildDatabaseCommand(capabilities));

    skryniaCommands.register(program, capabilities);

    await program.parseAsync(process.argv);
}

async function entry() {
    const capabilities = root.make();
    return await gentleCall(capabilities, () => entryTyped(capabilities));
}

// Set up the command line interface with commander
if (require.main === module) {
    entry();
}

module.exports = {
    entry,
};
