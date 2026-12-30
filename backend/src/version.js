
const path = require('path');

/**
 * @typedef {object} Capabilities
 * @property {import("./subprocess/command").Command} git
 * @property {import("./logger").Logger} logger - A logger instance.
 * @property {import("./filesystem/reader").FileReader} reader - A file reader instance.
 * @property {import("./filesystem/checker").FileChecker} checker - A file checker instance.
 */

/**
 * @param {Capabilities} capabilities
 * @returns {Promise<string>}
 */
async function getVersionFromPackageJson(capabilities) {
    const packageJsonPath = path.join(__dirname, '..', '..', 'package.json');
    const packageJsonFile = await capabilities.checker.instantiate(packageJsonPath);
    const packageJson = await capabilities.reader.readFileAsText(packageJsonFile.path);
    const parsed = JSON.parse(packageJson);

    if (
        parsed !== null &&
        typeof parsed === "object" &&
        "version" in parsed &&
        typeof parsed.version === "string"
    ) {
        return parsed.version;
    }

    throw new Error("package.json did not contain a string version");
}

/**
 * The release of a browser-only build: a constant the build carries
 * (`frontend/vite.config.js`), so the running build's version is its own and never read
 * from the virtual file system all browser builds share
 * (`docs/specs/skrynia-browser-runtime.md`, "An update is one switch"). A Node
 * installation has no such constant, and reads its VERSION file or `git describe`.
 * @returns {string | undefined}
 */
function browserBuildVersion() {
    const build = globalThis.VOLODYSLAV_BUILD;
    return build !== undefined && build.browserOnly ? build.version : undefined;
}

/**
 * @param {Capabilities} capabilities
 * @returns {Promise<string>}
 */
async function getVersion(capabilities) {
    const browserVersion = browserBuildVersion();
    if (browserVersion !== undefined) {
        return browserVersion;
    }

    // First, try to read version from VERSION file (for installed versions)
    const versionFilePath = path.join(__dirname, '..', '..', 'VERSION');
    try {
        // Check if VERSION file exists and read it using capabilities
        const versionFile = await capabilities.checker.instantiate(versionFilePath);
        const version = await capabilities.reader.readFileAsText(versionFile.path);
        return version.trim();
    } catch {
        // VERSION file doesn't exist, try git
    }

    // Fall back to git describe (for development versions)
    await capabilities.git.ensureAvailable();
    try {
        const repositoryPath = __dirname;
        const { stdout } = await capabilities.git.call(
            "-C",
            repositoryPath,
            "describe"
        );
        return stdout.trim();
    } catch (error) {
        try {
            return await getVersionFromPackageJson(capabilities);
        } catch {
            // If git and package metadata are not available, we can assume that the version is unknown.
            const message =
                typeof error === 'object' && error !== null && "message" in error
                    ? String(error.message)
                    : String(error);
            capabilities.logger.logError({ error }, `Could not determine version: ${message}`);
            return "unknown";
        }
    }
}

module.exports = {
    getVersion,
};
