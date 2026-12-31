const routes = require("./routes");
const rootRouter = routes.root;
const uploadRouter = routes.upload;
const pingRouter = routes.ping;
const staticRouter = routes.static;
const transcribeRouter = routes.transcribe;
const transcribeAllRouter = routes.transcribeAll;
const periodicRouter = routes.periodic;
const entriesRouter = routes.entries;
const configRouter = routes.config;
const ontologyRouter = routes.ontology;
const syncRouter = routes.sync;
const graphRouter = routes.graph;
const versionRouter = routes.version;
const assetsRouter = routes.assets;
const audioRecordingSessionRouter = routes.audioRecordingSession;
const diarySummaryRouter = routes.diarySummary;
const devicesRouter = routes.devices;
const expressApp = require("./express_app");
const { getVersion } = require("./version");
const { scheduleAll, ensureDailyTasksAvailable } = require("./jobs");
const { getBasePath } = require("./base_path");
const { deleteUnfinishedAssets } = require("./event_log_storage");
const { answerStorageFull } = require("./storage_full");

/** @typedef {import('./filesystem/deleter').FileDeleter} FileDeleter */
/** @typedef {import('./random/seed').NonDeterministicSeed} NonDeterministicSeed */
/** @typedef {import('./filesystem/dirscanner').DirScanner} DirScanner */
/** @typedef {import('./filesystem/copier').FileCopier} FileCopier */
/** @typedef {import('./filesystem/writer').FileWriter} FileWriter */
/** @typedef {import('./filesystem/appender').FileAppender} FileAppender */
/** @typedef {import('./filesystem/creator').FileCreator} FileCreator */
/** @typedef {import('./filesystem/checker').FileChecker} FileChecker */
/** @typedef {import('./subprocess/command').Command} Command */
/** @typedef {import('./environment').Environment} Environment */
/** @typedef {import('./logger').Logger} Logger */
/** @typedef {import('./notifications').Notifier} Notifier */
/** @typedef {import('./capabilities/root').Capabilities} Capabilities */
/** @typedef {import('./ai/diary_questions').AIDiaryQuestions} AIDiaryQuestions */
/** @typedef {import('./exiter').Exiter} Exiter */

/**
 * The routers the app mounts, in order, with the paths they are mounted at. The
 * Node server and the browser runtime's engine worker mount the same list.
 * @param {Capabilities} capabilities
 * @returns {Promise<Array<{ path: string, router: import("express").Router }>>}
 */
async function routeMounts(capabilities) {
    const basePath = await getBasePath(capabilities);
    const api = `${basePath}/api`;
    return [
        { path: api, router: uploadRouter.makeRouter(capabilities) },
        { path: api, router: rootRouter.makeRouter(capabilities) },
        { path: api, router: pingRouter.makeRouter(capabilities) },
        { path: api, router: transcribeRouter.makeRouter(capabilities) },
        { path: api, router: transcribeAllRouter.makeRouter(capabilities) },
        { path: api, router: periodicRouter.makeRouter(capabilities) },
        { path: api, router: entriesRouter.makeRouter(capabilities) },
        { path: api, router: configRouter.makeRouter(capabilities) },
        { path: api, router: ontologyRouter.makeRouter(capabilities) },
        { path: api, router: syncRouter.makeRouter(capabilities) },
        { path: api, router: graphRouter.makeRouter(capabilities) },
        { path: api, router: versionRouter.makeRouter(capabilities) },
        { path: api, router: assetsRouter.makeRouter(capabilities) },
        { path: api, router: audioRecordingSessionRouter.makeRouter(capabilities) },
        { path: api, router: diarySummaryRouter.makeRouter(capabilities) },
        { path: api, router: devicesRouter.makeRouter(capabilities) },
        { path: `${basePath}/`, router: staticRouter.makeRouter(capabilities) },
    ];
}

/**
 * The global error handler — catches errors passed via next(err) from any middleware
 * (e.g. multer parse errors, unhandled route errors). Without it, Express's default
 * handler responds with 500 and logs nothing to the pino logger.
 * @param {Capabilities} capabilities
 * @returns {(err: Error & {status?: number, code?: string}, req: import('express').Request, res: import('express').Response, next: import('express').NextFunction) => void}
 */
function routeErrorHandler(capabilities) {
    return (err, req, res, _next) => {
        // A route that lets the error through (the graph inspection routes, an entry
        // save) may have needed a dropped value while vau.place could not be reached.
        if (routes.answerNeedsVauPlace(res, err)) {
            return;
        }
        // A browser whose storage is full refused a write; a Node server never meets one.
        if (answerStorageFull(res, err)) {
            capabilities.logger.logError({ path: req.path, method: req.method }, "A route's write was refused: this browser's storage is full");
            return;
        }
        capabilities.logger.logError(
            {
                path: req.path,
                method: req.method,
                error: err instanceof Error ? err.message : String(err),
                code: err.code,
                stack: err instanceof Error ? err.stack : undefined,
            },
            "Unhandled route error"
        );
        if (!res.headersSent) {
            res.status(err.status || 500).json({ success: false, error: err.message || "Internal error" });
        }
    };
}

/**
 * @param {Capabilities} capabilities
 * @param {import("express").Express} app
 * @returns {Promise<void>}
 * @description Adds routes to the Express application.
 */
async function addRoutes(capabilities, app) {
    for (const { path, router } of await routeMounts(capabilities)) {
        app.use(path, router);
    }
    app.use(routeErrorHandler(capabilities));
}

/**
 * @param {Capabilities} capabilities
 * @param {import('express').Express} app
 * @returns {Promise<void>} - A promise that resolves when the dependencies are ensured.
 * @description Ensures that the necessary startup dependencies are available.
 */
async function ensureStartupDependencies(capabilities, app) {
    await addRoutes(capabilities, app);
    await capabilities.environment.ensureEnvironmentIsInitialized(
        capabilities.environment
    );
    await capabilities.notifier.ensureNotificationsAvailable();
    await capabilities.git.ensureAvailable();
    await capabilities.rsync.ensureAvailable();
    await capabilities.state.ensureAccessible();
    await ensureDailyTasksAvailable(capabilities);
    await capabilities.wifiChecker.ensureAvailable();
    await deleteUnfinishedAssets(capabilities);
    await capabilities.interface.ensureInitialized();
}

/**
 * @param {Capabilities} capabilities
 * @param {import("express").Express} app
 */
async function initialize(capabilities, app) {
    await ensureStartupDependencies(capabilities, app);
    await scheduleAll(capabilities);
    capabilities.logger.logInfo({}, "Initialization complete.");
}

/**
 * Converts an address object to a string representation.
 * @param {ReturnType<import("http").Server["address"]>} address - The address object.
 * @returns {string} - The string representation of the address.
 */
function addressToString(address) {
    if (typeof address === "string") {
        return address;
    }
    if (address === null) {
        return "unknown";
    }
    return `${address.address}:${address.port}`;
}

/**
 * @param {Capabilities} capabilities
 */
async function startWithCapabilities(capabilities) {
    await capabilities.logger.setup();
    const version = await getVersion(capabilities);
    capabilities.logger.logInfo({ version }, `Volodyslav version: ${version}`);
    const app = expressApp.make();
    // The following line is commented out because HTTP call logging is too verbose by default.
    // TODO: configure a better logging strategy for HTTP calls.
    // capabilities.logger.enableHttpCallsLogging(app);
    await expressApp.run(capabilities, app, async (app, server) => {
        const address = server.address();
        const addressString = addressToString(address);
        capabilities.logger.logInfo(
            { address },
            `Server started on ${addressString}`
        );
        await initialize(capabilities, app);
    });
}

/**
 * @param {Capabilities} capabilities
 * @returns {() => Promise<void>}
 */
function start(capabilities) {
    return () => startWithCapabilities(capabilities);
}

module.exports = {
    addRoutes,
    routeErrorHandler,
    routeMounts,
    ensureStartupDependencies,
    initialize,
    start,
};
