const { resolvePath } = require("./resolve_executable_path");
const { callSubprocess, callSubprocessWithInput } = require("./call");

/**
 * @typedef {CommandClass} Command
 */

class CommandClass {
    /** @type {string} */
    command;

    /**
     * @param {string} command - The command to execute.
     */
    constructor(command) {
        this.command = command;
    }

    /**
     * Executes the command with the given arguments and options.
     *
     * @param {string[]} args - The arguments to pass to the command.
     * @returns {Promise<{ stdout: string, stderr: string }>} - The result of the subprocess execution.
     * @throws 
     */
    async call(...args) {
        const commandPath = await resolvePath(this.command);
        return callSubprocess(commandPath, args);
    }

    /**
     * Executes the command with `input` on its standard input.
     *
     * @param {string} input - The text written to the command's standard input.
     * @param {string[]} args - The arguments to pass to the command.
     * @returns {Promise<{ stdout: Buffer, stderr: string }>} - The raw standard output.
     */
    async callWithInput(input, ...args) {
        const commandPath = await resolvePath(this.command);
        return callSubprocessWithInput(commandPath, args, input);
    }

    /**
     * Ensures that the command executable exists in the PATH.
     *
     * @returns {Promise<void>} - Resolves if the command is available, rejects if not.
     */
    async ensureAvailable() {
        await resolvePath(this.command);
    }
}

/**
 * Registers a subprocess command.
 *
 * @param {string} command - The command to register.
 * @returns {Command}
 */
function registerCommand(command) {
    return new CommandClass(command);
}

module.exports = {
    registerCommand,
};
