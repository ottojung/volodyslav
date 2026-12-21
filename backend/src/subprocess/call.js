const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");

class ProcessFailedError extends Error {
    /**
     * @param {string} message
     * @param {unknown} [originalError]
     */
    constructor(message, originalError) {
        super(message);
        this.name = "ProcessFailedError";
        this.originalError = originalError;
    }
}

/**
 * @param {unknown} object
 * @returns {object is ProcessFailedError}
 */
function isProcessFailedError(object) {
    return object instanceof ProcessFailedError;
}

const callSubprocessPromise = promisify(execFile);

/**
 * Executes a subprocess and returns a promise with the result.
 *
 * @param {string} command - The command to execute.
 * @param {string[]} args - The arguments to pass to the command.
 * @returns {Promise<{ stdout: string, stderr: string }>} - The result of the subprocess execution.
 * @throws {ProcessFailedError} - If the subprocess fails to execute.
 */
async function callSubprocess(command, args) {
    try {
        return await callSubprocessPromise(command, args);
    } catch (error) {
        const qcommand = JSON.stringify(command);
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new ProcessFailedError(`Failed to execute subprocess ${qcommand}: ${errorMessage}`, error);
    }
}

/**
 * Executes a shell expression and returns a promise with the result.
 *
 * @param {string} expression - The shell expression to execute.
 * @returns {Promise<{ stdout: string, stderr: string }>} - The result of the subprocess execution.
 * @throws {ProcessFailedError} - If the subprocess fails to execute.
 */
async function callShellSubprocess(expression) {
    try {
        return await callSubprocessPromise(expression, [], { shell: true });
    } catch (error) {
        const qcommand = JSON.stringify(expression);
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new ProcessFailedError(`Failed to execute shell command ${qcommand}: ${errorMessage}`, error);
    }
}


/**
 * Runs a command with `input` written to its standard input, and returns its
 * standard output as raw bytes.
 *
 * A caller which feeds a long-running batch protocol, such as
 * `git cat-file --batch`, needs both: the requests go to standard input, and
 * the answers carry byte lengths, so they must be split as bytes rather than
 * as decoded text.
 *
 * @param {string} command - The resolved executable path.
 * @param {string[]} args
 * @param {string} input
 * @returns {Promise<{ stdout: Buffer, stderr: string }>}
 */
function callSubprocessWithInput(command, args, input) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
        /** @type {Buffer[]} */
        const out = [];
        /** @type {Buffer[]} */
        const err = [];
        child.stdout.on("data", (chunk) => out.push(chunk));
        child.stderr.on("data", (chunk) => err.push(chunk));
        child.on("error", (error) => {
            const qcommand = JSON.stringify(command);
            reject(new ProcessFailedError(`Failed to execute subprocess ${qcommand}: ${error.message}`, error));
        });
        child.on("close", (code) => {
            const stderr = Buffer.concat(err).toString("utf8");
            if (code !== 0) {
                const qcommand = JSON.stringify(command);
                const error = new Error(`exit code ${String(code)}: ${stderr}`);
                reject(new ProcessFailedError(`Failed to execute subprocess ${qcommand}: ${error.message}`, error));
                return;
            }
            resolve({ stdout: Buffer.concat(out), stderr });
        });
        child.stdin.on("error", () => {
            // A child which exits before reading its whole input reports the
            // failure through its exit code, which `close` handles.
        });
        child.stdin.end(input);
    });
}

module.exports = {
    callSubprocess,
    callSubprocessWithInput,
    callShellSubprocess,
    isProcessFailedError,
};
