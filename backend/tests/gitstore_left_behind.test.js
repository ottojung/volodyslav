/**
 * What a killed git process or an older copy of the directory leaves in the local
 * repository must not stop every later synchronization without a way out.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const { workingRepository } = require("../src/gitstore");
const { getMockedRootCapabilities } = require("./spies");
const { stubDatetime, stubEnvironment, stubLogger } = require("./stubs");

jest.setTimeout(60000);

const WORKING_PATH = "local";

/** A device with a local repository which is in step with its remote. */
async function makeSynchronizedDevice() {
    const capabilities = getMockedRootCapabilities();
    stubLogger(capabilities);
    stubEnvironment(capabilities);
    stubDatetime(capabilities);
    capabilities.environment.hostname = () => "phone";
    const remote = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "left-behind-")), "remote.git");
    await capabilities.git.call("init", "--bare", "--quiet", "--", remote);
    const workDir = path.join(capabilities.environment.workingDirectory(), WORKING_PATH);
    fs.mkdirSync(workDir, { recursive: true });
    await capabilities.git.call("init", "--quiet", "--initial-branch", "phone-main", "--", workDir);
    const device = { capabilities, workDir, origin: { url: remote } };
    await commitFile(device, "first");
    await synchronize(device);
    return device;
}

/** @param {*} device @param {string} name */
async function commitFile({ capabilities, workDir }, name) {
    fs.writeFileSync(path.join(workDir, name), name);
    await capabilities.git.call("-C", workDir, "add", "--all");
    await capabilities.git.call(
        "-C", workDir, "-c", "user.name=v", "-c", "user.email=v", "commit", "--quiet", "-m", name
    );
}

/** @param {*} device */
async function synchronize({ capabilities, origin }) {
    await workingRepository.synchronize(capabilities, WORKING_PATH, origin);
}

/** @param {*} device @returns {Promise<string>} */
async function remoteFiles({ capabilities, origin }) {
    return (await capabilities.git.call("-C", origin.url, "ls-tree", "--name-only", "phone-main")).stdout.trim();
}

/** @param {*} device @param {string} name @param {number} ageInMinutes */
function leaveLock({ capabilities, workDir }, name, ageInMinutes) {
    const lock = path.join(workDir, ".git", name);
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "");
    const written = capabilities.datetime.now().toMillis() / 1000 - ageInMinutes * 60;
    fs.utimesSync(lock, written, written);
    return lock;
}

describe("lock files of a killed git process", () => {
    test.each(["index.lock", "HEAD.lock", "refs/heads/phone-main.lock", "refs/remotes/origin/phone-main.lock"])(
        "an abandoned %s does not stop a synchronization",
        async (name) => {
            const device = await makeSynchronizedDevice();
            await commitFile(device, "second");
            const lock = leaveLock(device, name, 10);

            await synchronize(device);

            expect(fs.existsSync(lock)).toBe(false);
            expect(await remoteFiles(device)).toBe("first\nsecond");
        }
    );

    test("a lock written a moment ago is left to the git process that may hold it", async () => {
        const device = await makeSynchronizedDevice();
        const lock = leaveLock(device, "index.lock", 1);

        await expect(synchronize(device)).rejects.toThrow("index.lock");

        expect(fs.existsSync(lock)).toBe(true);
    });
});

test("an older copy of the repository which was used again is reported with what to do", async () => {
    const device = await makeSynchronizedDevice();
    const copy = device.workDir + ".copy";
    fs.cpSync(device.workDir, copy, { recursive: true });
    await commitFile(device, "newer");
    await synchronize(device);
    fs.rmSync(device.workDir, { recursive: true });
    fs.renameSync(copy, device.workDir);
    await commitFile(device, "after-restore");

    await expect(synchronize(device)).rejects.toThrow("an older copy of this device's directory was put back");

    expect(await remoteFiles(device)).toBe("first\nnewer");
    expect(fs.existsSync(path.join(device.workDir, "after-restore"))).toBe(true);
});
