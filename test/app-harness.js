// Starts the real main-process wiring (lib/app.js) on the fakes of
// ./fake-electron, with a temporary data directory and a clock the test moves.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeElectron, ROOT } = require('./fake-electron');
const { startApp } = require('../lib/app');

const START_TIME = 1750000000000;
// Public example addresses; neither belongs to the developer.
const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const OTHER_WALLET = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';

const tempDirs = [];

function tempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-app-'));
    tempDirs.push(dir);
    return dir;
}

function cleanUp() {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
}

// boot() in lib/app.js continues after `await app.whenReady()`: one turn of
// the event loop lets it (and any IPC promise chain) finish.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function readLog(dataDir, name = 'moonshot.log') {
    const file = path.join(dataDir, 'logs', name);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * An fs whose calls fail on demand, for "the disk says no" cases.
 * @param {(name: string, args: unknown[]) => boolean} shouldFail
 */
function flakyFs(shouldFail) {
    return new Proxy(fs, {
        get(target, name) {
            const member = target[name];
            if (typeof member !== 'function') return member;
            return (...args) => {
                if (shouldFail(name, args)) {
                    throw Object.assign(new Error(`EACCES: permission denied (simulated ${String(name)})`), { code: 'EACCES' });
                }
                return member.apply(target, args);
            };
        },
    });
}

/**
 * @param {object} [options]
 * @param {string} [options.userData]   reuse a data directory (a second launch)
 * @param {object} [options.config]     settings on disk before the app starts
 * @param {object} [options.electron]   options for createFakeElectron
 * @param {object} [options.fs]         a replacement fs module
 * @param {Function} [options.Worker]   a replacement for the fake Worker class
 */
async function launch(options = {}) {
    const userData = options.userData || tempDir();
    if (options.config !== undefined) {
        fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ config: options.config }));
    }
    const fake = createFakeElectron({ userData, ...options.electron });
    const clock = { now: START_TIME };
    startApp({
        electron: fake.electron,
        process: fake.process,
        rootDir: ROOT,
        Worker: options.Worker || fake.Worker,
        fs: options.fs,
        os: { homedir: () => path.join(userData, 'home') },
        timers: fake.timers,
        now: () => clock.now,
    });
    await settle();

    const win = fake.windows[0] || null;
    const api = win ? fake.loadPreload(win).api : null;
    const views = [];
    if (api) api.onView((view) => { views.push(view); });
    const readJson = (name) => JSON.parse(fs.readFileSync(path.join(userData, name), 'utf8'));
    return {
        ...fake,
        userData,
        clock,
        win,
        api,
        /** Every view the page received, oldest first. */
        views,
        tray: fake.trays[0] || null,
        log: () => readLog(userData),
        /** The file that keeps the shares apart from the rest. */
        shareLog: () => readLog(userData, 'shares.log'),
        events: () => readLog(userData).map((line) => line.event),
        config: () => readJson('config.json').config,
        state: () => readJson('state.json'),
        /** The page reports the height of its content, as renderer.js does after layout. */
        pageReady(height = 212) { api.resize(height); },
        /** The most recent worker thread the app created. */
        worker: () => fake.workers.at(-1),
    };
}

module.exports = { ROOT, START_TIME, WALLET, OTHER_WALLET, tempDir, cleanUp, settle, readLog, flakyFs, launch };
