/**
 * Command-line commands for the Skrynia transport
 * (`docs/specs/skrynia-grants-and-devices.md`, `docs/specs/skrynia-migration.md`).
 *
 * - `skrynia-setup`: the operator's first installation: a new secret root, the app and
 *   invitation grants, the first owner device, and its owner link.
 * - `join <link>`: join this installation to the folder an invitation link opens.
 * - `devices`: list the devices of this installation's folder.
 * - `add-device`, `restore-device`, `remove-device`: owner-device management.
 *
 * Each command calls ordinary grant operations only; nothing runs on vau.place but the
 * shared grant service.
 */

const skrynia = require("./skrynia");
const { fromDays } = require("./datetime");
const { skryniaSync } = require("./generators");

/** @typedef {import('./capabilities/root').Capabilities} Capabilities */
/** @typedef {import('commander').Command} Command */

const INVITATION_DAYS = 7;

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
        inviteToken: install.invite.token, restoreFrom: undefined,
    };
    const { link } = await skrynia.inviteDevice(client, owner, { appUrl, label, expires: expiresIn(capabilities), owner: true });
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
 * @param {(context: { client: import('./skrynia').GrantClient, settings: import('./skrynia').TransportSettings, store: import('./skrynia').LocalStore }) => Promise<void>} procedure
 */
async function withTransport(capabilities, procedure) {
    const { store, settings, client } = await skryniaSync.openJoinedTransport(capabilities);
    try {
        await procedure({ client, settings, store });
    } finally {
        await store.close();
    }
}

/**
 * @param {Capabilities} capabilities
 */
async function devices(capabilities) {
    await withTransport(capabilities, async ({ client, settings }) => {
        const keys = await skrynia.listAll(client, settings.tokens.read, skrynia.registrationsScope(settings.root));
        for (const key of keys) {
            const registration = JSON.parse(skrynia.fromUtf8((await client.get(key)).value));
            const self = key.endsWith("/" + settings.device.name) ? " (this device)" : "";
            capabilities.logger.printf(`${String(registration["device"])}  ${String(registration["label"])}${self}`);
        }
    });
}

/**
 * @param {Capabilities} capabilities
 * @param {Record<string, unknown>} options
 * @param {string | undefined} restoreFrom
 */
async function addDevice(capabilities, options, restoreFrom) {
    await withTransport(capabilities, async ({ client, settings, store }) => {
        const appUrl = requiredOption(options["appUrl"], "app-url");
        const label = requiredOption(options["label"], "label");
        const expires = expiresIn(capabilities);
        const { link, device, invitationKey } = await skrynia.inviteDevice(client, settings, {
            appUrl, label, expires, owner: options["owner"] === true,
            restoreFrom: restoreFrom === undefined ? undefined : skrynia.parseDeviceName(restoreFrom),
        });
        // Deleted by this device's synchronization once the new device registers.
        await skryniaSync.rememberInvitation(store, { key: invitationKey, device: device.name, expires });
        capabilities.logger.printf(`Device ${device.name} ("${label}"). Its link (open it once, within ${INVITATION_DAYS} days):\n${link}`);
    });
}

/**
 * @param {Capabilities} capabilities
 * @param {string} name
 */
async function removeDevice(capabilities, name) {
    await withTransport(capabilities, async ({ client, settings }) => {
        await skrynia.removeDevice(client, await skrynia.readDeviceIssuers(client, settings.root, skrynia.parseDeviceName(name)));
        capabilities.logger.printf(`Device ${name} can no longer write. Its records stay readable by every device.`);
    });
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
        .action((options) => run(() => addDevice(capabilities, options, undefined))());
    program.command("restore-device").argument("<device>")
        .description("On an owner device: freeze a lost device and make a link that continues its writer")
        .requiredOption("--label <name>").requiredOption("--app-url <url>")
        .action((device, options) => run(() => addDevice(capabilities, options, String(device)))());
    program.command("skrynia-volume")
        .description("Measure this installation's Journal and media, read-only, to size the grants")
        .action(() => run(async () => {
            const report = await skryniaSync.measureLiveVolume(capabilities);
            capabilities.logger.printf(JSON.stringify(report, null, 2));
        })());
    program.command("remove-device").argument("<device>").description("On an owner device: stop a device writing")
        .action((device) => run(() => removeDevice(capabilities, String(device)))());
}

module.exports = {
    register,
};
