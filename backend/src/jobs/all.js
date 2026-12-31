const { processDiaryAudios } = require("../diary");
const { executeDailyTasks } = require("./daily");
const { runDiarySummaryPipeline } = require("./diary_summary");
const { fromObject: Duration } = require("../datetime");
const { synchronizeAll, isSynchronizeAllError, isAssetsSyncError, isGeneratorsSyncError } = require("../sync");
const { skryniaSync } = require("../generators");

/** @typedef {import('../scheduler').Registration} Registration */

/**
 * @typedef {import('../capabilities/root').Capabilities} Capabilities
 */

/**
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function everyHour(capabilities) {
    capabilities.logger.logInfo({}, "Running every hour tasks");

    await processDiaryAudios(capabilities).catch((error) => {
        capabilities.logger.logError({ error }, "Error in processDiaryAudios");
    });

    await synchronizeAll(capabilities).catch((error) => {
        if (!isSynchronizeAllError(error)) {
            capabilities.logger.logError({ error }, "Unexpected error during synchronization");
            return;
        }
        for (const e of error.errors) {
            if (isAssetsSyncError(e)) {
                capabilities.logger.logError({ error: e }, "Error during assets directory synchronization");
            } else if (isGeneratorsSyncError(e)) {
                capabilities.logger.logError({ error: e }, "Error during generators database synchronization");
            } else {
                capabilities.logger.logError({ error: e }, "Error during synchronization");
            }
        }
    });

    if (await skryniaSync.isSkryniaTransportSelected(capabilities)) {
        // On vau.place whichever device runs first this hour takes the job.
        await skryniaSync.runUnderLease(capabilities, "diary-summary", () => runDiarySummaryPipeline(capabilities))
            .then((outcome) => {
                if (!outcome.ran) {
                    capabilities.logger.logInfo({ holder: outcome.holder }, "Another device runs the diary summary this hour");
                }
            })
            .catch((error) => {
                capabilities.logger.logError({ error }, "Error in diary summary pipeline");
            });
        return;
    }

    const currentHostname = capabilities.environment.hostname();
    const analyzerHostname = capabilities.environment.analyzerHostname();
    if (currentHostname !== analyzerHostname) {
        capabilities.logger.logInfo(
            { currentHostname, analyzerHostname },
            "Not the analyzer host, skipping diary summary"
        );
    } else {
        await runDiarySummaryPipeline(capabilities).catch((error) => {
            capabilities.logger.logError({ error }, "Error in diary summary pipeline");
        });
    }
}

/**
 * Daily tasks that run at 2AM.
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function daily(capabilities) {
    capabilities.logger.logInfo({}, "Running daily tasks");

    await executeDailyTasks(capabilities).catch((error) => {
        capabilities.logger.logError({ error }, "Error in daily tasks");
    });
}

/**
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function allTasks(capabilities) {
    await everyHour(capabilities).catch((error) =>
        capabilities.logger.logDebug({ error }, "Error in all tasks")
    );
}

/**
 * Schedules all tasks using the new declarative scheduler.
 * @param {Capabilities} capabilities
 * @returns {Promise<void>}
 */
async function scheduleAll(capabilities) {
    // Use a reasonable retry delay for scheduled tasks - 5 minutes
    const retryDelay = Duration({minutes: 5});

    // Define all task registrations
    /** @type {Registration[]} */
    const registrations = [
        ["every-hour", "0 * * * *", () => everyHour(capabilities), retryDelay],
        ["daily-2am", "0 2 * * *", () => daily(capabilities), retryDelay],
    ];

    // Initialize the scheduler with all registrations
    await capabilities.scheduler.initialize(registrations);
}

/**
 * @param {Capabilities} capabilities
 */
function runAllTasks(capabilities) {
    return async () => {
        await capabilities.logger.setup();
        capabilities.logger.logInfo({}, "Running all periodic tasks now");
        await allTasks(capabilities);
        capabilities.logger.logInfo({}, "All periodic tasks have been run.");
    };
}

module.exports = {
    everyHour,
    daily,
    allTasks,
    scheduleAll,
    runAllTasks,
};
