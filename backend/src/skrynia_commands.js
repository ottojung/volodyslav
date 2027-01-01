/**
 * Command-line commands for the Skrynia transport
 * (`docs/specs/skrynia-grants-and-devices.md`, `docs/specs/skrynia-migration.md`).
 *
 * - `skrynia-setup`: the operator's first installation: a new secret root, the app and
 *   invitation grants, the first owner device, and its owner link.
 * - `join <link>`: join this installation to the folder an invitation link opens.
 * - `devices`: list the devices of this installation's folder.
 * - `add-device`, `restore-device`, `disconnect-device`, `reconnect-device`: owner-device management.
 *
 * Each command calls ordinary grant operations only; nothing runs on vau.place but the
 * shared grant service.
 */

const skrynia = require("./skrynia");
const { fromDays } = require("./datetime");
const { skryniaSync } = require("./generators");

/** @typedef {import('./capabilities/root').Capabilities} Capabilities */
/** @typedef {import('commander').Command} Command */

const { INVITATION_DAYS } = skryniaSync.deviceAdmin;

/**
 * @param {Capabilities} capabilities
 * @returns {string}
 */
function expiresIn(capabilities) {
    return capabilities.datetime.now().advance(fromDays(INVITATION_DAYS)).toISOString();
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
function requiredOption(value, name) {
    if (typeof value !== "string" || value.length === 0) throw new Error("missing option --" + name);
    return value;
}

/**
 * @param {Capabilities} capabilities
 * @param {Record<string, unknown>} options
 */
async function setup(capabilities, options) {
    const endpoint = requiredOption(options["endpoint"], "endpoint");
    const programId = requiredOption(options["program"], "program");
    const appUrl = requiredOption(options["appUrl"], "app-url");
    const issuerFile = requiredOption(options["issuerFile"], "issuer-file");
    const label = requiredOption(options["label"], "label");
    const operatorToken = (await capabilities.reader.readFileAsText(requiredOption(options["operatorToken"], "operator-token"))).trim();
    const maxBytes = Number(options["maxBytes"]);
    const maxObjects = Number(options["maxObjects"]);
    if (!Number.isSafeInteger(maxBytes) || !Number.isSafeInteger(maxObjects)) throw new Error("--max-bytes and --max-objects must be integers");
    const client = skrynia.makeGrantClient({ transport: capabilities.grantTransport, endpoint, programId, wait: async () => undefined });
    const install = await skrynia.setupInstallation(client, operatorToken, { maxBytes, maxObjects });
    const file = await capabilities.creator.createFile(issuerFile);
    await capabilities.writer.writeFile(file, JSON.stringify({
        format: 1, root: install.root.text, app: install.app.issued, invite: install.invite.issued,
    }, null, 2) + "\n");
    const owner = {
        endpoint, programId, root: install.root, device: skrynia.parseDeviceName("ownerownerownerx"), label, installation: "",
        tokens: { own: "", reg: "", media: "", jobs: "", read: "" },
        ownerToken: install.app.ownerToken, ownerGrantId: install.app.issued.grantId,
        inviteToken: install.invite.token, restoreFrom: undefined, cache: undefined,
    };
    const { link } = await skrynia.inviteDevice(client, owner, {
        appUrl, label, expires: expiresIn(capabilities), owner: true, browser: true,
    });
    capabilities.logger.printf(`Issuer tokens written to ${issuerFile}. Owner link (open it once):\n${link}`);
}

/**
 * @param {Capabilities} capabilities
 * @param {string} link
 */
async function join(capabilities, link) {
    const settings = await skryniaSync.joinWithInvitationLink(capabilities, link);
    capabilities.logger.printf(`Joined as device ${settings.device.name} ("${settings.label}"). The next synchronization uses vau.place.`);
}

/**
 * @param {Capabilities} capabilities
 */
async function devices(capabilities) {
    const listing = await skryniaSync.deviceAdmin.listDevices(capabilities);
    for (const { device, label, self } of listing.devices) {
        capabilities.logger.printf(`${device}  ${label}${self ? " (this device)" : ""}`);
    }
    if (listing.cacheRoom !== null) {
        capabilities.logger.printf(cacheRoomWarningText(listing.cacheRoom));
    }
}

/**
 * The plain words for cache caps that no longer fit on vau.place at once.
 * @param {{ neededBytes: number, limitBytes: number, neededObjects: number, limitObjects: number, browsers: Array<string> }} room
 * @returns {string}
 */
function cacheRoomWarningText(room) {
    const mb = (/** @type {number} */ bytes) => Math.ceil(bytes / (1024 * 1024));
    return `The cache folders on vau.place no longer fit at once: they could need ${mb(room.neededBytes)} MB ` +
        `and ${room.neededObjects} objects, and this folder holds at most ${mb(room.limitBytes)} MB and ` +
        `${room.limitObjects} objects. When they fill up, publishing can fail. ` +
        `Disconnect a browser you no longer use (${room.browsers.join(", ")}).`;
}

/**
 * @param {Capabilities} capabilities
 * @param {Record<string, unknown>} options
 * @param {string | undefined} restoreFrom
 */
async function addDevice(capabilities, options, restoreFrom) {
    const label = requiredOption(options["label"], "label");
    // The command line runs on a computer, so a link it makes is for a computer unless
    // `--browser` says otherwise.
    const { link, device, cacheRefused } = await skryniaSync.deviceAdmin.addDevice(capabilities, {
        appUrl: requiredOption(options["appUrl"], "app-url"), label, owner: options["owner"] === true, restoreFrom,
        browser: options["browser"] === true,
    });
    capabilities.logger.printf(`Device ${device} ("${label}"). Its link (open it once, within ${INVITATION_DAYS} days):\n${link}`);
    if (cacheRefused !== null) {
        capabilities.logger.printf(`It joins without a cache folder on vau.place: ${cacheRefused}. Add one later with add-cache-folder.`);
    }
}

/**
 * @param {Capabilities} capabilities
 * @param {string} name
 */
async function disconnectDevice(capabilities, name) {
    await skryniaSync.deviceAdmin.disconnectDevice(capabilities, name);
    capabilities.logger.printf(`Device ${name} is disconnected: no device synchronizes with it until it is reconnected. Its records on vau.place stay.`);
}

/**
 * @param {Capabilities} capabilities
 * @param {string} name
 */
async function reconnectDevice(capabilities, name) {
    await skryniaSync.deviceAdmin.reconnectDevice(capabilities, name);
    capabilities.logger.printf(`Device ${name} is reconnected: it synchronizes again.`);
}

/**
 * @param {Capabilities} capabilities
 * @param {string} name
 */
async function addCacheFolder(capabilities, name) {
    await skryniaSync.deviceAdmin.addCacheFolder(capabilities, name);
    capabilities.logger.printf(`Device ${name} has a cache folder; it takes it up at its next synchronization.`);
}

/**
 * @param {Command} program
 * @param {Capabilities} capabilities
 */
function register(program, capabilities) {
    /** @param {() => Promise<void>} procedure */
    const run = (procedure) => async () => {
        await capabilities.logger.setup();
        await procedure();
    };
    program.command("skrynia-setup")
        .description("First installation on vau.place: make the secret root and grants and print the owner link")
        .requiredOption("--operator-token <file>").requiredOption("--endpoint <url>").requiredOption("--program <hex>")
        .requiredOption("--app-url <url>").requiredOption("--issuer-file <file>").requiredOption("--label <name>")
        .requiredOption("--max-bytes <n>").requiredOption("--max-objects <n>")
        .action((options) => run(() => setup(capabilities, options))());
    program.command("join").argument("<link>").description("Join this installation to a Volodyslav folder on vau.place")
        .action((link) => run(() => join(capabilities, String(link)))());
    program.command("devices").description("List the devices of this installation's folder")
        .action(() => run(() => devices(capabilities))());
    program.command("add-device").description("On an owner device: make an invitation link for a new device")
        .requiredOption("--label <name>").requiredOption("--app-url <url>").option("--owner")
        .option("--browser", "the new device is a browser, with a cache folder; by default it is a computer running Node (volodyslav join)")
        .action((options) => run(() => addDevice(capabilities, options, undefined))());
    program.command("restore-device").argument("<device>")
        .description("On an owner device: freeze a lost device and make a link that continues its writer")
        .requiredOption("--label <name>").requiredOption("--app-url <url>")
        .option("--browser", "the new device is a browser, with a cache folder; by default it is a computer running Node (volodyslav join)")
        .action((device, options) => run(() => addDevice(capabilities, options, String(device)))());
    program.command("skrynia-volume")
        .description("Measure this installation's Journal and media, read-only, to size the grants")
        .action(() => run(async () => {
            const report = await skryniaSync.measureLiveVolume(capabilities);
            capabilities.logger.printf(JSON.stringify(report, null, 2));
        })());
    program.command("disconnect-device").argument("<device>")
        .description("On an owner device: disconnect a device, so no device synchronizes with it")
        .action((device) => run(() => disconnectDevice(capabilities, String(device)))());
    program.command("reconnect-device").argument("<device>").description("On an owner device: reconnect a disconnected device")
        .action((device) => run(() => reconnectDevice(capabilities, String(device)))());
    program.command("add-cache-folder").argument("<device>")
        .description("On an owner device: give a browser that joined without one its cache folder on vau.place")
        .action((device) => run(() => addCacheFolder(capabilities, String(device)))());
}

module.exports = {
    register,
};
