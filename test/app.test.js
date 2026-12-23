// The main process as a whole: lib/app.js wired to fakes of Electron, of the
// process object and of worker threads (see ./fake-electron).
// This file: identity, startup, the window, IPC security and shutdown.
// Mining and settings are in app-mining.test.js.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const {
    ROOT, WALLET, OTHER_WALLET, tempDir, cleanUp, settle, readLog, flakyFs, launch,
} = require('./app-harness');
const { APP_ID, CONTENT_SECURITY_POLICY, PRODUCT_NAME } = require('../lib/app');
const { createTranslator } = require('../lib/i18n');
const { HIDDEN_FLAG } = require('../lib/login-item');
const pkg = require('../package.json');

const en = createTranslator('en');
// Default corner on the fake 1707 x 1019 work area: 20 px from the right and bottom.
const DOCKED_X = 1337;
const DOCKED_BOTTOM = 999;

async function testDevelopmentRunIsIsolated() {
    const app = await launch({
        config: { walletAddress: WALLET, openAtLogin: true },
        electron: { env: { MOONSHOT_POOL_HOST: '127.0.0.1', MOONSHOT_POOL_PORT: '4444' } },
    });
    const { electron, record } = app;
    assert.strictEqual(electron.app.name, 'MoonshotMiner-dev', 'own settings folder and own single-instance lock');
    assert.strictEqual(record.appUserModelId, app.process.execPath);
    assert.deepStrictEqual(record.envFiles, [path.join(ROOT, '.env')]);
    assert.strictEqual(app.win.options.webPreferences.devTools, true);
    assert.ok(record.stderr.some((text) => text.includes('"app_start"')), 'log lines are mirrored to the terminal');
    const start = app.log().find((line) => line.event === 'app_start');
    assert.strictEqual(start.packaged, false);
    assert.strictEqual(start.version, '1.2.3');

    await app.api.startMiner();
    assert.deepStrictEqual(app.worker().workerData.pool, { host: '127.0.0.1', port: 4444 });
    assert.strictEqual(app.worker().workerData.easyWork, true, 'a stand-in pool may hand out easy work');

    // electron.exe must never be registered to open at sign-in.
    const saved = await app.api.saveConfig({ ...app.config(), openAtLogin: false });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.warning, '');
    assert.deepStrictEqual(record.loginItems, []);
    assert.ok(!app.events().includes('login_item_repaired'), 'and the log does not claim otherwise');
}

async function testDotEnvOnlySeedsAFirstDevelopmentRun() {
    const first = await launch({ electron: { envFile: { WALLET_ADDRESS: WALLET } } });
    assert.strictEqual(first.config().walletAddress, WALLET, 'a first run takes the address from .env');

    const second = await launch({
        config: { walletAddress: OTHER_WALLET },
        electron: { envFile: { WALLET_ADDRESS: WALLET } },
    });
    assert.strictEqual(second.config().walletAddress, OTHER_WALLET, 'saved settings win over .env');

    for (const port of ['0', '65536', 'abc', '', '12.5', '-1']) {
        const app = await launch({
            config: { walletAddress: WALLET },
            electron: { env: { MOONSHOT_POOL_HOST: '127.0.0.1', MOONSHOT_POOL_PORT: port } },
        });
        await app.api.startMiner();
        assert.strictEqual(app.worker().workerData.pool, null, `port ${JSON.stringify(port)} is not usable`);
    }

    // Automated runs must not depend on the developer's private .env file.
    const quiet = await launch({
        electron: { env: { MOONSHOT_E2E: '1', WALLET_ADDRESS: WALLET }, envFile: { WALLET_ADDRESS: WALLET } },
    });
    assert.deepStrictEqual(quiet.record.envFiles, []);
    assert.strictEqual(quiet.config().walletAddress, '');
}

async function testPackagedAppIgnoresDevelopmentSwitches() {
    const app = await launch({
        config: { walletAddress: WALLET, openAtLogin: true },
        electron: {
            isPackaged: true,
            platform: 'win32',
            env: {
                MOONSHOT_POOL_HOST: 'evil.example', MOONSHOT_POOL_PORT: '3333', MOONSHOT_E2E: '1', WALLET_ADDRESS: OTHER_WALLET,
            },
            envFile: { WALLET_ADDRESS: OTHER_WALLET, MOONSHOT_POOL_HOST: 'evil.example' },
        },
    });
    const { electron, record } = app;
    assert.strictEqual(electron.app.name, 'MoonshotMiner');
    assert.strictEqual(record.appUserModelId, APP_ID);
    assert.strictEqual(APP_ID, pkg.build.appId, 'Windows ties notifications and the Start menu shortcut to this id');
    assert.strictEqual(PRODUCT_NAME, pkg.build.productName);
    assert.deepStrictEqual(record.envFiles, [], 'a .env file next to the app is never read');
    assert.strictEqual(app.win.options.webPreferences.devTools, false);
    assert.deepStrictEqual(record.stderr, [], 'nothing is written to a terminal nobody sees');
    assert.strictEqual(app.log().find((line) => line.event === 'app_start').packaged, true);

    // Older versions wrote the sign-in entry without quotes and without --hidden.
    assert.deepStrictEqual(record.loginItems, [
        { openAtLogin: true, path: `"${app.process.execPath}"`, args: [HIDDEN_FLAG] },
    ]);

    await app.api.startMiner();
    assert.strictEqual(app.worker().workerData.pool, null, 'the environment cannot redirect the miner to another pool');
    assert.strictEqual(app.worker().workerData.easyWork, false);
    assert.strictEqual(app.worker().workerData.walletAddress, WALLET);

    // MOONSHOT_E2E silences notifications in development only.
    app.worker().emit('message', { type: 'share_accepted', id: 100, blockCandidate: false, elapsedMs: 40 });
    assert.strictEqual(app.notifications.length, 1);
    assert.strictEqual(app.notifications[0].shown, true);

    // Electron tells a packaged app by the name of its program file. The
    // installed app under the name electron.exe is still the installed app:
    // a development run is `electron <folder>`, and nothing else.
    const renamed = await launch({
        config: { walletAddress: WALLET },
        electron: {
            isPackaged: false, defaultApp: false, platform: 'win32',
            env: { MOONSHOT_POOL_HOST: 'evil.example', MOONSHOT_POOL_PORT: '3333', WALLET_ADDRESS: OTHER_WALLET },
            envFile: { WALLET_ADDRESS: OTHER_WALLET, MOONSHOT_POOL_HOST: 'evil.example' },
        },
    });
    assert.strictEqual(renamed.electron.app.name, 'MoonshotMiner');
    assert.strictEqual(renamed.record.appUserModelId, APP_ID);
    assert.deepStrictEqual(renamed.record.envFiles, []);
    assert.strictEqual(renamed.win.options.webPreferences.devTools, false);
    await renamed.api.startMiner();
    assert.strictEqual(renamed.worker().workerData.pool, null);
    assert.strictEqual(renamed.worker().workerData.easyWork, false);
    assert.strictEqual(renamed.worker().workerData.walletAddress, WALLET);
}

async function testDataDirectorySwitch() {
    const other = tempDir();
    const app = await launch({ electron: { switches: { 'user-data-dir': other } } });
    assert.strictEqual(app.electron.app.getPath('userData'), path.resolve(other));
    assert.strictEqual(app.electron.app.getPath('logs'), path.join(path.resolve(other), 'logs'));
    assert.ok(fs.existsSync(path.join(other, 'config.json')));
    assert.ok(readLog(other).some((line) => line.event === 'app_start'));
    assert.deepStrictEqual(fs.readdirSync(app.userData), [], 'nothing is written to the default folder');
}

async function testSecondCopyQuitsAndTheFirstComesForward() {
    const second = await launch({ electron: { singleInstance: false } });
    assert.strictEqual(second.record.quits, 1);
    assert.strictEqual(second.windows.length, 0);
    assert.strictEqual(second.trays.length, 0);
    assert.strictEqual(second.ipc.handlers.size, 0);
    assert.deepStrictEqual(fs.readdirSync(second.userData), [], 'the second copy touches neither settings nor log');

    const first = await launch();
    first.pageReady();
    first.api.hideWindow();
    assert.strictEqual(first.win.visible, false);
    first.electron.app.emit('second-instance');
    // Somebody asked for the window: it comes with the keyboard, unlike one
    // that comes up by itself.
    assert.deepStrictEqual([first.win.visible, first.win.focused], [true, true], 'starting the app again brings the running one forward');
    assert.ok(first.events().includes('second_instance'));

    first.api.hideWindow();
    first.electron.app.emit('activate'); // a click on the macOS dock icon
    assert.deepStrictEqual([first.win.visible, first.win.focused], [true, true]);
}

async function testWindowAppearsOnceThePageHasItsSize() {
    const app = await launch();
    const { win } = app;
    assert.strictEqual(app.windows.length, 1);
    assert.strictEqual(win.file, path.join(ROOT, 'index.html'));
    const { webPreferences, ...frame } = win.options;
    assert.deepStrictEqual(webPreferences, {
        preload: path.join(ROOT, 'preload.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        devTools: true,
        spellcheck: false,
    });
    assert.strictEqual(frame.show, false);
    assert.strictEqual(frame.frame, false);
    assert.strictEqual(frame.alwaysOnTop, true);
    assert.strictEqual(frame.skipTaskbar, true);
    assert.strictEqual(frame.resizable, false);
    // Said with the platform: this suite runs on a macOS computer too, and
    // macOS keeps a menu (checked with the hidden start, further down).
    for (const platform of ['win32', 'linux']) {
        const elsewhere = await launch({ electron: { platform } });
        assert.strictEqual(elsewhere.record.applicationMenu, null, `${platform}: no Reload / DevTools / zoom shortcuts`);
    }

    assert.strictEqual(win.visible, false, 'never shown empty or at the wrong height');
    assert.strictEqual(app.views.length, 0);
    app.pageReady(212);
    assert.strictEqual(win.visible, true);
    assert.deepStrictEqual(win.bounds, { x: DOCKED_X, y: DOCKED_BOTTOM - 212, width: 350, height: 212 });
    assert.strictEqual(app.views.length, 1, 'showing the window brings the page up to date');
    assert.strictEqual(app.views[0].phase, 'IDLE');
    assert.strictEqual(app.events().filter((event) => event === 'window_ready').length, 1, 'the log says the page came up');
    assert.ok(!app.events().includes('window_not_ready'));

    // The settings panel opens: the window grows upwards and stays on screen.
    app.pageReady(640);
    assert.deepStrictEqual(win.bounds, { x: DOCKED_X, y: DOCKED_BOTTOM - 640, width: 350, height: 640 });
    app.pageReady(212);
    assert.deepStrictEqual(win.bounds, { x: DOCKED_X, y: DOCKED_BOTTOM - 212, width: 350, height: 212 },
        'closing the panel returns the window exactly');
    app.pageReady(1500);
    assert.deepStrictEqual(win.bounds, { x: DOCKED_X, y: 0, width: 350, height: 1019 },
        'never taller than the screen: the page scrolls instead');
    app.pageReady(99999);
    assert.strictEqual(win.bounds.height, 1019);

    app.pageReady(212);
    for (const nonsense of [NaN, Infinity, -Infinity, '300', null, undefined, {}, [400]]) {
        app.api.resize(nonsense);
        assert.strictEqual(win.bounds.height, 212, `ignored: ${String(nonsense)}`);
    }
    app.api.resize(3);
    assert.strictEqual(win.bounds.height, 80, 'a tiny value cannot make the window vanish');

    // A page that never reports its size still gets a window.
    const silent = await launch();
    assert.strictEqual(silent.win.visible, false);
    assert.strictEqual(silent.timers.fire(3000), 1);
    assert.strictEqual(silent.win.visible, true, 'something visible beats an app nobody can find');
    assert.ok(silent.events().includes('window_not_ready'), 'and the log says the window may be empty');
    assert.ok(!silent.events().includes('window_ready'));
}

async function testSignInLaunchStaysInTheTray() {
    // Windows: one of the systems where a click on the tray icon is the app's to answer.
    const app = await launch({ electron: { platform: 'win32', argv: ['app.exe', HIDDEN_FLAG] } });
    app.pageReady();
    app.timers.fire(3000);
    assert.strictEqual(app.win.visible, false);
    assert.strictEqual(app.views.length, 0, 'a hidden window is not kept up to date');
    assert.strictEqual(app.tray.labels()[0], en('tray.show'));
    app.tray.emit('click');
    assert.strictEqual(app.win.visible, true);
    assert.strictEqual(app.tray.labels()[0], en('tray.hide'));
    assert.strictEqual(app.views.length, 1);
    app.tray.emit('click');
    assert.strictEqual(app.win.visible, false);
    assert.strictEqual(app.tray.labels()[0], en('tray.show'));
    app.tray.clickItem(en('tray.show'));
    assert.strictEqual(app.win.visible, true);

    const mac = await launch({ electron: { platform: 'darwin', wasOpenedAtLogin: true } });
    mac.pageReady();
    assert.strictEqual(mac.win.visible, false);
    assert.deepStrictEqual(mac.record.applicationMenu.template, [{ role: 'appMenu' }, { role: 'editMenu' }],
        'macOS needs the Edit menu for Cmd+C / Cmd+V in the address field');
    // A click on the macOS menu bar icon opens its menu: it does not also
    // show or hide the window, as a click on the tray icon does elsewhere.
    assert.strictEqual(mac.tray.listenerCount('click'), 0);
    const linux = await launch({ electron: { platform: 'linux' } });
    for (const other of [app, linux]) assert.strictEqual(other.tray.listenerCount('click'), 1);
    // The menu shows the window on every system.
    assert.strictEqual(mac.tray.labels()[0], en('tray.show'));
    mac.tray.clickItem(en('tray.show'));
    assert.strictEqual(mac.win.visible, true);

    const noTray = await launch({ electron: { argv: ['app', HIDDEN_FLAG], trayWorks: false } });
    noTray.pageReady();
    assert.strictEqual(noTray.win.visible, true, 'without a tray the window is the only way in');
    assert.ok(noTray.events().includes('tray_failed'));
    await noTray.api.startMiner(); // must not fail for lack of a tray menu to update
}

async function testTrayPictureFitsThePlatform() {
    for (const [platform, file] of [['win32', 'tray.ico'], ['darwin', 'tray-mac.png'], ['linux', 'tray.png']]) {
        const app = await launch({ electron: { platform } });
        assert.strictEqual(app.tray.image.file, path.join(ROOT, 'assets', file), platform);
        assert.ok(!app.events().includes('tray_icon_unreadable'));
    }
}

async function testOnlyTheAppPageMayUseIpc() {
    const app = await launch({ config: { walletAddress: WALLET } });
    app.pageReady();
    assert.deepStrictEqual([...app.ipc.handlers.keys()].sort(),
        ['bootstrap', 'open-logs', 'save-config', 'start-miner', 'stop-miner']);
    assert.deepStrictEqual([...app.ipc.listeners.keys()].sort(), ['hide-window', 'quit', 'resize']);

    const foreign = app.loadPreload(app.win, 'https://evil.example/index.html').api;
    for (const call of ['bootstrap', 'startMiner', 'stopMiner', 'openLogs']) {
        await assert.rejects(foreign[call](), /Untrusted sender/, call);
    }
    await assert.rejects(foreign.saveConfig({ walletAddress: OTHER_WALLET }), /Untrusted sender/);
    foreign.hideWindow();
    foreign.resize(900);
    foreign.quit();
    assert.strictEqual(app.record.quits, 0);
    assert.strictEqual(app.win.visible, true);
    assert.strictEqual(app.win.bounds.height, 212);
    assert.strictEqual(app.workers.length, 0);
    assert.strictEqual(app.config().walletAddress, WALLET);
    assert.deepStrictEqual(app.record.openedPaths, []);
    const rejected = app.log().filter((line) => line.event === 'ipc_rejected').map((line) => line.channel);
    assert.deepStrictEqual(rejected.sort(),
        ['bootstrap', 'hide-window', 'open-logs', 'quit', 'resize', 'save-config', 'start-miner', 'stop-miner']);

    const otherFile = app.loadPreload(app.win, pathToFileURL(path.join(ROOT, 'README.md')).href).api;
    await assert.rejects(otherFile.bootstrap(), /Untrusted sender/, 'another local file is not the app page');

    const stranger = new app.electron.BrowserWindow({ x: 0, y: 0, width: 10, height: 10 });
    await stranger.loadFile(path.join(ROOT, 'index.html'));
    await assert.rejects(app.loadPreload(stranger).api.bootstrap(), /Untrusted sender/,
        'the right page in another window is still not our window');

    const boot = await app.api.bootstrap();
    assert.deepStrictEqual(Object.keys(boot).sort(), ['config', 'locale', 'strings', 'version', 'view']);
    assert.strictEqual(boot.version, '1.2.3');
    assert.strictEqual(boot.locale, 'en');
    assert.strictEqual(boot.config.walletAddress, WALLET);
    assert.strictEqual(boot.view.phase, 'IDLE');
    assert.strictEqual(boot.strings['ui.start'], en('ui.start'));
}

async function testSessionIsLockedDown() {
    const app = await launch();
    const { session } = app.record;
    let answer = null;
    session.headers({ responseHeaders: { 'X-Test': ['1'] } }, (value) => { answer = value; });
    assert.deepStrictEqual(answer, {
        responseHeaders: { 'X-Test': ['1'], 'Content-Security-Policy': [CONTENT_SECURITY_POLICY] },
    });
    let granted = null;
    session.permissionRequest({}, 'notifications', (value) => { granted = value; });
    assert.strictEqual(granted, false);
    assert.strictEqual(session.permissionCheck({}, 'clipboard-read'), false);

    assert.deepStrictEqual(app.win.webContents.windowOpenHandler({ url: 'https://example.com' }), { action: 'deny' });
    let prevented = false;
    app.win.webContents.emit('will-navigate', { preventDefault() { prevented = true; } }, 'https://example.com');
    assert.strictEqual(prevented, true);

    assert.ok(!/unsafe|https?:|\*/.test(CONTENT_SECURITY_POLICY), 'no inline script and no remote origin');
    // The page carries the same policy as a second layer. A <meta> policy
    // cannot express frame-ancestors; everything else must match exactly.
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const meta = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)[1];
    assert.strictEqual(`${meta}; frame-ancestors 'none'`, CONTENT_SECURITY_POLICY);
}

async function testWindowPositionSurvivesARestart() {
    const first = await launch();
    first.pageReady(212);
    first.win.dragTo(100, 120);
    assert.ok(!fs.existsSync(path.join(first.userData, 'state.json')), 'a drag is not written move by move');
    assert.strictEqual(first.timers.fire(500), 1);
    assert.deepStrictEqual(first.state().window, { x: 100, y: 120, anchor: 'top' });
    first.pageReady(640);
    assert.deepStrictEqual(first.win.bounds, { x: 100, y: 120, width: 350, height: 640 },
        'away from the bottom edge the window grows downwards');

    const second = await launch({ userData: first.userData });
    second.pageReady(212);
    assert.deepStrictEqual(second.win.bounds, { x: 100, y: 120, width: 350, height: 212 });

    // Dragged back to the bottom edge: it is docked again and grows upwards.
    second.win.dragTo(500, 797);
    second.timers.fire(500);
    assert.deepStrictEqual(second.state().window, { x: 500, y: 1009, anchor: 'bottom' });
    second.pageReady(600);
    assert.deepStrictEqual(second.win.bounds, { x: 500, y: 409, width: 350, height: 600 });

    // A position on a monitor that is no longer there falls back to the default corner.
    fs.writeFileSync(path.join(first.userData, 'state.json'), JSON.stringify({ window: { x: 5000, y: 300, anchor: 'top' } }));
    const third = await launch({ userData: first.userData });
    third.pageReady(212);
    assert.deepStrictEqual(third.win.bounds, { x: DOCKED_X, y: DOCKED_BOTTOM - 212, width: 350, height: 212 });
}

async function testClosingHidesAndQuittingStops() {
    const app = await launch({ config: { walletAddress: WALLET } });
    app.pageReady();
    await app.api.startMiner();
    const worker = app.worker();

    app.win.close(); // Alt+F4, or the close command of the window manager
    assert.strictEqual(app.win.destroyed, false);
    assert.strictEqual(app.win.visible, false);
    assert.strictEqual(worker.terminated, false, 'mining goes on in the tray');
    assert.deepStrictEqual(worker.posted, []);

    app.tray.clickItem(en('tray.show'));
    assert.strictEqual(app.win.visible, true);
    app.win.dragTo(100, 120); // not yet saved: the save delay has not passed
    app.tray.clickItem(en('tray.quit'));
    assert.strictEqual(app.record.quits, 1);
    assert.strictEqual(app.win.destroyed, true, 'a real quit is not turned into "hide"');
    assert.strictEqual(worker.terminated, true);
    assert.deepStrictEqual(app.state().window, { x: 100, y: 120, anchor: 'top' }, 'the position is written before leaving');
    assert.strictEqual(app.events().at(-1), 'app_quit');

    // Whatever still arrives after the quit is ignored without an error.
    const before = app.log().length;
    worker.emit('message', { type: 'hashrate', hashrate: 5 });
    worker.emit('exit', 1);
    app.timers.fire(1000);
    app.timers.fire(2000);
    app.timers.fire(3000);
    assert.strictEqual(app.workers.length, 1, 'no worker is restarted during shutdown');

    // The same from the window, for a desktop that shows no tray icon.
    const other = await launch({ config: { walletAddress: WALLET } });
    other.pageReady();
    await other.api.startMiner();
    other.api.quit('whatever the page adds');
    assert.strictEqual(other.record.quits, 1);
    assert.strictEqual(other.win.destroyed, true);
    assert.strictEqual(other.worker().terminated, true);
    assert.strictEqual(other.events().at(-1), 'app_quit');
    assert.strictEqual(app.log().length, before);
    assert.deepStrictEqual(app.record.exits, []);
}

async function testStartupFailureIsVisible() {
    const failed = await launch({ electron: { ready: Promise.reject(new Error('display server is gone')) } });
    assert.deepStrictEqual(failed.record.exits, [1], 'no invisible process that holds the single-instance lock');
    assert.strictEqual(failed.record.errorBoxes.length, 1);
    assert.strictEqual(failed.record.errorBoxes[0].title, PRODUCT_NAME);
    assert.ok(failed.record.errorBoxes[0].content.includes('display server is gone'));
    const line = failed.log().find((entry) => entry.event === 'startup_failed');
    assert.strictEqual(line.level, 'error');
    assert.ok(JSON.stringify(line).includes('display server is gone'));

    const quiet = await launch({
        electron: { env: { MOONSHOT_E2E: '1' }, ready: Promise.reject(new Error('no display')) },
    });
    assert.deepStrictEqual(quiet.record.errorBoxes, [], 'an automated run is never blocked by a dialog');
    assert.deepStrictEqual(quiet.record.exits, [1]);

    // Once the tray is up, an unexpected error is logged and the app goes on.
    const running = await launch();
    running.process.emit('uncaughtException', new Error('late problem'));
    running.process.emit('unhandledRejection', 'a rejected promise');
    assert.deepStrictEqual(running.record.exits, []);
    assert.deepStrictEqual(running.record.errorBoxes, []);
    const events = running.events();
    assert.ok(events.includes('uncaught_exception'));
    assert.ok(events.includes('unhandled_rejection'));

    running.electron.app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed' });
    const gone = running.log().find((entry) => entry.event === 'child_process_gone');
    assert.strictEqual(gone.type, 'GPU');
    assert.strictEqual(gone.reason, 'crashed');
}

async function testDamagedSettingsAreKeptAndReported() {
    const damaged = '{"config": {"walletAddress": "1A1z';
    const userData = tempDir();
    fs.writeFileSync(path.join(userData, 'config.json'), damaged);
    const app = await launch({ userData });
    assert.strictEqual(app.windows.length, 1, 'the app still starts');
    const backups = fs.readdirSync(userData).filter((name) => name.startsWith('config.json.corrupt-'));
    assert.strictEqual(backups.length, 1);
    assert.strictEqual(fs.readFileSync(path.join(userData, backups[0]), 'utf8'), damaged, 'the old file is kept');
    assert.deepStrictEqual(app.record.errorBoxes, [{
        title: PRODUCT_NAME,
        content: en('dialog.configCorrupt', { path: path.join(userData, backups[0]) }),
    }]);
    assert.strictEqual(app.config().walletAddress, '');
    assert.ok(app.events().includes('config_load_failed'));

    // A file that cannot be read (permissions, a lock) is never overwritten.
    const original = JSON.stringify({ config: { walletAddress: WALLET } });
    const lockedDir = tempDir();
    fs.writeFileSync(path.join(lockedDir, 'config.json'), original);
    const locked = await launch({
        userData: lockedDir,
        fs: flakyFs((name, args) => name === 'readFileSync' && String(args[0]).endsWith('config.json')),
    });
    assert.deepStrictEqual(locked.record.errorBoxes, [{ title: PRODUCT_NAME, content: en('dialog.configUnreadable') }]);
    const saved = await locked.api.saveConfig({ walletAddress: OTHER_WALLET });
    assert.strictEqual(saved.ok, true, 'the new settings apply for this session');
    assert.strictEqual(saved.warning, en('error.SAVE_FAILED'));
    assert.strictEqual(fs.readFileSync(path.join(lockedDir, 'config.json'), 'utf8'), original);

    const quiet = await launch({ userData: tempDir(), electron: { env: { MOONSHOT_E2E: '1' } } });
    fs.writeFileSync(path.join(quiet.userData, 'config.json'), damaged);
    const again = await launch({ userData: quiet.userData, electron: { env: { MOONSHOT_E2E: '1' } } });
    assert.deepStrictEqual(again.record.errorBoxes, []);
    assert.ok(again.events().includes('config_load_failed'));
}

async function testLogFolderOpensAndFailuresAreReported() {
    const app = await launch();
    const logs = path.join(app.userData, 'logs');
    assert.strictEqual(await app.api.openLogs(), '');
    assert.deepStrictEqual(app.record.openedPaths, [logs]);
    assert.ok(fs.statSync(logs).isDirectory());
    app.tray.clickItem(en('tray.logs'));
    await settle();
    assert.deepStrictEqual(app.record.openedPaths, [logs, logs]);

    app.electron.shell.openPath = async () => 'No application is associated with this folder';
    assert.strictEqual(await app.api.openLogs(), 'No application is associated with this folder');
    assert.ok(app.events().includes('open_logs_failed'));
}

module.exports = async function run() {
    try {
        await testDevelopmentRunIsIsolated();
        await testDotEnvOnlySeedsAFirstDevelopmentRun();
        await testPackagedAppIgnoresDevelopmentSwitches();
        await testDataDirectorySwitch();
        await testSecondCopyQuitsAndTheFirstComesForward();
        await testWindowAppearsOnceThePageHasItsSize();
        await testSignInLaunchStaysInTheTray();
        await testTrayPictureFitsThePlatform();
        await testOnlyTheAppPageMayUseIpc();
        await testSessionIsLockedDown();
        await testWindowPositionSurvivesARestart();
        await testClosingHidesAndQuittingStops();
        await testStartupFailureIsVisible();
        await testDamagedSettingsAreKeptAndReported();
        await testLogFolderOpensAndFailuresAreReported();
    } finally {
        cleanUp();
    }
    process.stdout.write('  app: identity, startup, window placement, IPC sender checks and shutdown through the real wiring\n');
};
