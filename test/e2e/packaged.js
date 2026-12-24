// Smoke test of the packaged app: what `npm run pack` (or `npm run dist`) left
// in dist/ is checked and then started on a data folder of its own.
//
//   npm run pack && npm run test:packaged
//
// A development run cannot show a packaging mistake: a file that is missing
// from the archive, a tray picture that was not shipped, or a hardening switch
// that stops the app from starting. This run can. The release workflow runs it
// on every platform before anything is published.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { HIDDEN_FLAG } = require('../../lib/login-item');
const { readLog, failures } = require('./app-log');

const ROOT = path.join(__dirname, '..', '..');
const pkg = require(path.join(ROOT, 'package.json'));
const PRODUCT = pkg.build.productName;
const READY_TIMEOUT_MS = 90000;
const EXIT_TIMEOUT_MS = 15000;
const POLL_MS = 250;

// Electron's "fuses": switches inside the binary, found by this marker. After
// it come a version byte, a length byte, and one character per switch:
// '0' off, '1' on, 'r' removed. https://www.electronjs.org/docs/latest/tutorial/fuses
const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
const FUSE_ORDER = [
    'runAsNode', 'enableCookieEncryption', 'enableNodeOptionsEnvironmentVariable', 'enableNodeCliInspectArguments',
    'enableEmbeddedAsarIntegrityValidation', 'onlyLoadAppFromAsar', 'loadBrowserProcessSpecificV8Snapshot',
    'grantFileProtocolExtraPrivileges',
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where electron-builder puts the unpacked app for the platform this runs on. */
function locateApp(distDir) {
    if (process.platform === 'win32') {
        const dir = path.join(distDir, 'win-unpacked');
        const executable = path.join(dir, `${PRODUCT}.exe`);
        return { executable, fuseFile: executable, resources: path.join(dir, 'resources') };
    }
    if (process.platform === 'darwin') {
        const contents = path.join(distDir, process.arch === 'arm64' ? 'mac-arm64' : 'mac', `${PRODUCT}.app`, 'Contents');
        return {
            executable: path.join(contents, 'MacOS', PRODUCT),
            fuseFile: path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework'),
            resources: path.join(contents, 'Resources'),
        };
    }
    const dir = path.join(distDir, 'linux-unpacked');
    const executable = path.join(dir, pkg.name);
    return { executable, fuseFile: executable, resources: path.join(dir, 'resources') };
}

/** The switches as they are in the binary: { runAsNode: '0', ... }. */
function readFuses(file) {
    const binary = fs.readFileSync(file);
    const at = binary.indexOf(FUSE_SENTINEL);
    assert.ok(at >= 0, `no fuse marker in ${file}`);
    const start = at + FUSE_SENTINEL.length;
    assert.strictEqual(binary[start], 1, 'unknown fuse format version');
    const count = binary[start + 1];
    const wire = binary.toString('latin1', start + 2, start + 2 + count);
    return Object.fromEntries(FUSE_ORDER.map((name, index) => [name, wire[index]]));
}

function checkFuses(app) {
    const wanted = pkg.build.electronFuses;
    const actual = readFuses(app.fuseFile);
    for (const [name, enabled] of Object.entries(wanted)) {
        assert.ok(FUSE_ORDER.includes(name), `package.json names a fuse this test does not know: ${name}`);
        assert.strictEqual(actual[name], enabled ? '1' : '0', `fuse ${name}`);
    }
    return Object.entries(wanted).map(([name, enabled]) => `${name}=${enabled ? 'on' : 'off'}`).join(', ');
}

function listFiles(dir, keep, base = dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return listFiles(full, keep, base);
        return keep(entry.name) ? [path.relative(base, full).split(path.sep).join('/')] : [];
    });
}

// The file names in an asar archive, read from its header: two size fields of
// a "pickle", then the length of a JSON text, then that text.
function archivedFiles(asarPath) {
    const descriptor = fs.openSync(asarPath, 'r');
    try {
        const sizes = Buffer.alloc(16);
        fs.readSync(descriptor, sizes, 0, 16, 0);
        const json = Buffer.alloc(sizes.readUInt32LE(12));
        fs.readSync(descriptor, json, 0, json.length, 16);
        const walk = (node, prefix) => Object.entries(node.files).flatMap(([name, entry]) => (
            entry.files ? walk(entry, `${prefix}${name}/`) : [`${prefix}${name}`]));
        return walk(JSON.parse(json.toString('utf8')), '');
    } finally {
        fs.closeSync(descriptor);
    }
}

// Exactly what the app loads at run time, and nothing else: no tests, no
// documents, no private .env file.
function checkArchive(app) {
    const expected = [
        'package.json', 'main.js', 'preload.js', 'renderer.js', 'miner.worker.js', 'index.html', 'styles.css', 'icon.png',
        ...listFiles(path.join(ROOT, 'lib'), (name) => name.endsWith('.js')).map((file) => `lib/${file}`),
        ...listFiles(path.join(ROOT, 'assets'), () => true).map((file) => `assets/${file}`),
    ].sort();
    assert.ok(!fs.existsSync(path.join(app.resources, 'app')), 'the app code is also shipped outside the archive');
    const archived = archivedFiles(path.join(app.resources, 'app.asar')).sort();
    assert.deepStrictEqual(archived, expected, 'the archive does not hold exactly the files the app needs');
    return `${archived.length} files`;
}

// Start the app hidden, as at sign-in, and wait until its page has come up.
async function checkStart(app) {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-packaged-'));
    const args = [`--user-data-dir=${userData}`, HIDDEN_FLAG];
    // Hosted Linux runners cannot use Chromium's own sandbox.
    if (process.platform === 'linux' && process.env.CI) args.push('--no-sandbox');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // a developer's shell may carry it
    const child = spawn(app.executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let exit = null;
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => { exit = { error }; });
    child.on('exit', (code, signal) => { exit = { code, signal }; });
    try {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        let entries = [];
        for (;;) {
            ({ entries } = readLog(userData));
            if (entries.some((entry) => entry.event === 'window_ready')) break;
            const [bad] = failures(entries, { starting: true });
            if (bad) throw new Error(`the app logged ${JSON.stringify(bad)}`);
            if (exit) throw new Error(`the app ended before its window was ready: ${JSON.stringify(exit)}`);
            if (Date.now() > deadline) throw new Error(`no window_ready within ${READY_TIMEOUT_MS} ms; log: ${JSON.stringify(entries)}`);
            await sleep(POLL_MS);
        }
        await sleep(4 * POLL_MS); // anything that fails right after start-up shows up now
        ({ entries } = readLog(userData));
        assert.deepStrictEqual(failures(entries), [], 'the log reports a failure');
        const start = entries.find((entry) => entry.event === 'app_start');
        assert.strictEqual(start.packaged, true);
        assert.strictEqual(start.version, pkg.version);
        assert.strictEqual(exit, null, 'the app ended by itself');
        const ready = entries.find((entry) => entry.event === 'window_ready');
        return `version ${start.version}, Electron ${start.electron}, page ready after ${ready.ms} ms`;
    } catch (error) {
        error.message += `\n--- output of the app ---\n${output.slice(-4000)}`;
        throw error;
    } finally {
        if (!exit) child.kill();
        const deadline = Date.now() + EXIT_TIMEOUT_MS;
        while (!exit && Date.now() < deadline) await sleep(POLL_MS);
        try {
            fs.rmSync(userData, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
        } catch (_) { /* a helper process still holds a file: the temp folder is left to the OS */ }
    }
}

async function main() {
    const distDir = path.resolve(process.argv[2] || path.join(ROOT, pkg.build.directories.output));
    const app = locateApp(distDir);
    if (!fs.existsSync(app.executable)) {
        throw new Error(`No packaged app at ${app.executable}. Run "npm run pack" first.`);
    }
    const checks = [
        ['the hardening switches are set as package.json asks', () => checkFuses(app)],
        ['the archive holds the app files and nothing else', () => checkArchive(app)],
        ['the packaged app starts and its page comes up', () => checkStart(app)],
    ];
    for (const [name, check] of checks) {
        const startedAt = Date.now();
        const detail = await check();
        process.stdout.write(`ok   ${name} (${Date.now() - startedAt} ms)\n       ${detail}\n`);
    }
    process.stdout.write(`\nPackaged app passed: ${checks.length} checks\n`);
}

main().catch((error) => {
    process.stderr.write(`\nPackaged app FAILED: ${error.stack || error}\n`);
    process.exit(1);
});
