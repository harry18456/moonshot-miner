// Composition root of the Electron main process: connects the tray, the status
// window, the settings file, the log file and the miner controller.
//
// The decisions live in the other ./lib modules. Electron, the process object
// and the Worker class are passed in, so this wiring is exercised in plain
// Node with fakes (test/app.test.js) as well as in the real app.

const path = require('path');
const { maskAddress } = require('./btc-address');
const { createLogger } = require('./logger');
const { createJsonStore } = require('./json-store');
const { createSettings } = require('./settings');
const { createMinerController, PHASE } = require('./miner-controller');
const { createNotifier } = require('./notifier');
const { createStatusWindow } = require('./status-window');
const { createTrayIcon, trayIconFile } = require('./tray-icon');
const { createDesktopNotifications } = require('./desktop-notifications');
const { registerIpc } = require('./ipc');
const { buildView, needsTick } = require('./view-model');
const { applyLoginItem, loginItemIsCurrent, startedHidden } = require('./login-item');

const PRODUCT_NAME = 'Moonshot Miner';
// Must match build.appId in package.json: the installer registers this id for
// the Start menu shortcut, and Windows ties notifications to it.
const APP_ID = 'com.moonshot.miner';
const TICK_MS = 1000;
// Stands for trouble that mining is trying to get out of by itself.
const RETRIED_TROUBLE = Symbol('retried trouble');
// A share is rare and worth keeping, and trouble with the connection can fill
// the main log until its oldest file is gone. So the lines about shares are
// written to a second file as well.
const SHARE_LOG = Object.freeze({
    fileName: 'shares.log',
    events: Object.freeze(['share_submitted', 'share_accepted', 'share_rejected', 'share_unknown', 'block_candidate_found']),
});
const CONTENT_SECURITY_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; "
    + "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// A development run (`npm start`) gets its own name, and with it its own
// settings, log files and single-instance lock. Otherwise it would fight the
// installed app for the lock and could overwrite its settings.
//
// A development run is `electron <folder>`: only then is defaultApp set.
// app.isPackaged alone goes by the name of the program file, so the installed
// app under the name "electron" would pass for one, and would then listen to
// the development switches in the environment.
function setUpIdentity({ app, process }) {
    const isDev = !app.isPackaged && process.defaultApp === true;
    app.name = isDev ? 'MoonshotMiner-dev' : 'MoonshotMiner';
    // Windows shows notifications only for an app it can identify. The
    // installer registers APP_ID; an unpackaged run is known by its executable.
    app.setAppUserModelId(isDev ? process.execPath : APP_ID);

    // Lets a second copy run on separate data (used by the end-to-end tests).
    const dataDir = app.commandLine.getSwitchValue('user-data-dir');
    if (dataDir) {
        app.setPath('userData', path.resolve(dataDir));
        app.setAppLogsPath(path.join(path.resolve(dataDir), 'logs'));
    }
    // The app shows one local page and has no use for either cache. Without
    // them Chromium keeps fewer files in the data folder.
    app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
    app.commandLine.appendSwitch('disable-http-cache');
    return isDev;
}

// Conveniences for development only. The packaged app reads none of them, so
// neither the environment nor a stray .env file can redirect a real miner.
function readDevOptions({ isDev, process, rootDir }) {
    if (!isDev) return { wallet: '', pool: null, quiet: false };
    // Automated runs: no desktop notifications, no blocking dialogs, and no
    // dependence on the developer's private .env file.
    const quiet = process.env.MOONSHOT_E2E === '1';
    if (!quiet) {
        try {
            process.loadEnvFile(path.join(rootDir, '.env'));
        } catch (_) { /* no .env file: nothing to load */ }
    }
    const host = process.env.MOONSHOT_POOL_HOST;
    const port = Number(process.env.MOONSHOT_POOL_PORT);
    return {
        wallet: quiet ? '' : (process.env.WALLET_ADDRESS || ''),
        pool: host && Number.isInteger(port) && port > 0 && port < 65536 ? { host, port } : null,
        quiet,
    };
}

// The default menu's Reload, DevTools, zoom and full-screen shortcuts have no
// place in a status window. macOS still needs the Edit menu, or Cmd+C / Cmd+V
// do nothing in the address field.
function applicationMenu(Menu, platform) {
    return platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]) : null;
}

function hardenSession(session) {
    // Content-Security-Policy for the local page (defence in depth: the page
    // loads only local files and makes no network requests itself).
    session.webRequest.onHeadersReceived((details, callback) => {
        callback({
            responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [CONTENT_SECURITY_POLICY] },
        });
    });
    // The page needs no camera, location, clipboard-read...: refuse all of it.
    session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
}

/**
 * Start the application.
 * @param {object} deps
 * @param {object} deps.electron   the 'electron' module
 * @param {object} deps.process    the Node.js process object
 * @param {string} deps.rootDir    directory of main.js, preload.js, index.html, icon.png and assets/
 * @param {Function} deps.Worker   worker_threads.Worker
 * @param {object} [deps.fs]
 * @param {object} [deps.os]
 * @param {{ setTimeout: Function, clearTimeout: Function }} [deps.timers]  replaced by the tests
 * @param {() => number} [deps.now]  epoch ms; replaced by the tests
 */
function startApp({
    electron, process, rootDir, Worker, fs = require('fs'), os = require('os'), timers = globalThis, now = Date.now,
}) {
    const { app, Menu, dialog, shell } = electron;
    const setTimer = (callback, delay) => timers.setTimeout(callback, delay);
    const clearTimer = (timer) => timers.clearTimeout(timer);
    const isDev = setUpIdentity({ app, process });
    const dev = readDevOptions({ isDev, process, rootDir });
    const logger = createLogger({
        dir: app.getPath('logs'),
        fs,
        mirror: isDev ? (line) => process.stderr.write(`${line}\n`) : undefined,
        copy: SHARE_LOG,
    });

    let settings = null;
    let controller = null;
    let statusWindow = null;
    let tray = null;
    let tickTimer = null;
    let trayShowsRunning = null;
    // What the window was last brought up for by itself: an error that ended
    // mining, RETRIED_TROUBLE, or null.
    let announced = null;
    let started = false;
    let isQuitting = false;

    function onUnexpectedError(event, error) {
        logger.error(event, { error });
        // After startup the tray app keeps running and the log has the details.
        if (started) return;
        // During startup there is no tray and no window yet: quitting with a
        // message beats an invisible process that keeps the single-instance lock.
        try {
            const reason = error && error.message ? error.message : String(error);
            if (!dev.quiet) dialog.showErrorBox(PRODUCT_NAME, `The app could not start.\n\n${reason}`);
        } catch (_) { /* no dialog available */ }
        app.exit(1);
    }

    function reportStoreProblem(store) {
        if (!store.loadError) return;
        logger.error('config_load_failed', { error: store.loadError, backup: store.corruptBackupPath });
        if (dev.quiet) return;
        dialog.showErrorBox(PRODUCT_NAME, store.corruptBackupPath
            ? settings.t('dialog.configCorrupt', { path: store.corruptBackupPath })
            : settings.t('dialog.configUnreadable'));
    }

    const loginItemOptions = () => ({
        platform: process.platform,
        app,
        fs,
        env: process.env,
        homedir: os.homedir(),
        execPath: process.execPath,
        name: PRODUCT_NAME,
    });

    // Returns false only when registering was tried and failed.
    function syncLoginItem() {
        // A development run must never register electron.exe to start at login.
        if (isDev) return true;
        const result = applyLoginItem({ ...loginItemOptions(), enabled: settings.getConfig().openAtLogin });
        if (!result.ok) logger.warn('login_item_failed', { error: result.error });
        return result.ok;
    }

    // At startup the entry is only repaired, never re-applied: writing it again
    // would switch back on what the user switched off in the system settings.
    function repairLoginItem() {
        if (isDev || !settings.getConfig().openAtLogin || loginItemIsCurrent(loginItemOptions())) return;
        logger.info('login_item_repaired');
        syncLoginItem();
    }

    // One snapshot of the miner state, as text, for the window and the tray.
    function currentView(time = now()) {
        return buildView({
            state: controller.getState(),
            config: settings.getConfig(),
            t: settings.t,
            locale: settings.getLocale(),
            now: time,
        });
    }

    function pushView() {
        if (tickTimer) clearTimer(tickTimer);
        tickTimer = null;
        const state = controller.getState();
        // One reading of the clock for the view and for the decision to
        // refresh it: with two, a share flash could be shown and never ended.
        const time = now();
        const view = currentView(time);
        tray.setToolTip(view.tooltip);
        if (state.running !== trayShowsRunning) {
            trayShowsRunning = state.running;
            tray.refreshMenu();
        }
        // A hidden window is brought up to date when it is shown.
        if (!statusWindow.isVisible()) return;
        statusWindow.send('view', view);
        // Countdowns and the short share flash change with time alone.
        if (needsTick(state, time)) tickTimer = setTimer(pushView, TICK_MS);
    }

    // Mining that cannot go on must not end in silence: a tray app is not
    // looked at. The window comes up with the reason, once for each time it
    // happens, and without the keyboard: nobody asked for it.
    //  - An error that ended mining: once for each error (a start that fails
    //    is one, also from "start mining when the app opens" at sign-in).
    //  - Trouble that is retried with long waits (the pool keeps refusing the
    //    sign-in, the worker keeps crashing): once, until mining works again
    //    or the user stops it. Other trouble in between does not count as new.
    function onMinerChange(state) {
        const trouble = state.phase !== PHASE.ERROR ? null : (state.running ? RETRIED_TROUBLE : state.error);
        if (trouble !== null && trouble !== announced) statusWindow.show({ focus: false });
        if (trouble !== null || state.phase === PHASE.MINING || !state.running) announced = trouble;
        pushView();
    }

    // A start from the tray menu that fails: the user asked, so the window
    // that says why is theirs to type in.
    function startFromTray() {
        if (!controller.start().ok) statusWindow.show();
    }

    function saveConfig(raw) {
        const result = settings.save(raw);
        if (!result.ok) {
            return { ok: false, errors: { walletAddress: settings.t(`error.${result.errors.walletAddress}`) } };
        }
        const { config, changed, persisted } = result;
        logger.info('config_saved', {
            wallet: maskAddress(config.walletAddress), cpuLimit: config.cpuLimit, minimalMode: config.minimalMode,
            autoStart: config.autoStart, openAtLogin: config.openAtLogin, notifyShares: config.notifyShares,
            language: config.language, changed, persisted,
        });
        if (changed.includes('language')) tray.refreshMenu();
        const loginItemOk = !changed.includes('openAtLogin') || syncLoginItem();
        // Only settings the worker uses are worth dropping the pool connection for.
        if (changed.includes('walletAddress') || changed.includes('cpuLimit')) controller.restart();
        pushView();
        const warnings = [
            persisted ? '' : settings.t('error.SAVE_FAILED'),
            loginItemOk ? '' : settings.t('error.LOGIN_ITEM_FAILED'),
        ].filter(Boolean);
        return {
            ok: true, config, strings: settings.uiStrings(), locale: settings.getLocale(), warning: warnings.join(' '),
        };
    }

    // Resolves to '' on success, otherwise to what went wrong.
    async function openLogs() {
        try {
            fs.mkdirSync(logger.dir, { recursive: true });
        } catch (_) { /* openPath reports the problem */ }
        const problem = await shell.openPath(logger.dir);
        if (problem) logger.warn('open_logs_failed', { message: problem });
        return problem;
    }

    function quit() {
        isQuitting = true;
        app.quit();
    }

    function buildController(store, notifier) {
        return createMinerController({
            spawnWorker: (workerData) => new Worker(path.join(rootDir, 'miner.worker.js'), { workerData }),
            getWorkerData: () => ({
                walletAddress: settings.getConfig().walletAddress,
                cpuLimit: settings.getConfig().cpuLimit,
                appVersion: app.getVersion(),
                pool: dev.pool,
                // Only a stand-in pool is let off the limits of a real one
                // (see EASY_WORK in miner.worker.js).
                easyWork: dev.pool !== null,
            }),
            logger,
            onChange: onMinerChange,
            onShare: (event) => notifier.onShare(event),
            initialCounts: store.get('shares'),
            saveCounts: (counts) => store.set('shares', counts),
            now,
            setTimer,
            clearTimer,
        });
    }

    function buildWindow(store) {
        return createStatusWindow({
            BrowserWindow: electron.BrowserWindow,
            screen: electron.screen,
            preloadPath: path.join(rootDir, 'preload.js'),
            pagePath: path.join(rootDir, 'index.html'),
            devTools: isDev,
            loadPosition: () => store.get('window'),
            savePosition: (position) => store.set('window', position),
            isQuitting: () => isQuitting,
            // Showing brings the page up to date; both change the tray menu.
            onVisibility: () => {
                tray.refreshMenu();
                pushView();
            },
            logger,
            setTimer,
            clearTimer,
            now,
        });
    }

    function buildTray(iconPath) {
        return createTrayIcon({
            Tray: electron.Tray,
            Menu,
            nativeImage: electron.nativeImage,
            iconPaths: [path.join(rootDir, 'assets', trayIconFile(process.platform)), iconPath],
            platform: process.platform,
            logger,
            t: settings.t,
            isRunning: () => controller.getState().running,
            isWindowVisible: () => statusWindow.isVisible(),
            actions: {
                toggleWindow: () => statusWindow.toggle(),
                start: startFromTray,
                stop: () => controller.stop(),
                openLogs,
                quit,
            },
        });
    }

    function createParts() {
        const iconPath = path.join(rootDir, 'icon.png');
        const notifications = createDesktopNotifications({
            Notification: electron.Notification,
            iconPath,
            logger,
            onClick: () => statusWindow.show(),
            muted: dev.quiet,
        });
        const notifier = createNotifier({
            show: notifications.show,
            getTranslator: () => settings.t,
            isEnabled: () => settings.getConfig().notifyShares,
            now,
        });
        // Share totals and the window position: kept apart from the settings, so
        // a problem with this file can never cost the user their wallet address.
        const file = createJsonStore({ filePath: path.join(app.getPath('userData'), 'state.json'), fs });
        if (file.loadError) logger.warn('state_load_failed', { error: file.loadError });
        // A write that fails costs nothing now, but after a restart the totals
        // or the position are older than the user saw them: the log says why.
        const store = {
            get: (key) => file.get(key),
            set(key, value) {
                if (!file.set(key, value)) logger.warn('state_not_saved', { key });
            },
        };
        controller = buildController(store, notifier);
        statusWindow = buildWindow(store);
        tray = buildTray(iconPath);
    }

    function registerChannels() {
        registerIpc({
            ipcMain: electron.ipcMain,
            isTrustedSender: (event) => statusWindow.isTrustedSender(event),
            logger,
            handlers: {
                bootstrap: () => ({
                    config: settings.getConfig(),
                    view: currentView(),
                    strings: settings.uiStrings(),
                    locale: settings.getLocale(),
                    version: app.getVersion(),
                }),
                'save-config': saveConfig,
                'start-miner': () => controller.start(),
                'stop-miner': () => {
                    controller.stop();
                    return { ok: true };
                },
                'open-logs': openLogs,
            },
            listeners: {
                resize: (height) => statusWindow.setContentHeight(height),
                'hide-window': () => statusWindow.hide(),
                quit: () => quit(),
            },
        });
    }

    async function boot() {
        await app.whenReady();
        Menu.setApplicationMenu(applicationMenu(Menu, process.platform));

        const configStore = createJsonStore({ filePath: path.join(app.getPath('userData'), 'config.json'), fs });
        settings = createSettings({ store: configStore, systemLocale: app.getLocale(), defaultWallet: dev.wallet });
        logger.info('app_start', {
            version: app.getVersion(), electron: process.versions.electron, platform: process.platform,
            arch: process.arch, packaged: app.isPackaged, locale: settings.getLocale(),
        });
        reportStoreProblem(configStore);
        hardenSession(electron.session.defaultSession);

        createParts();
        registerChannels();
        statusWindow.create();
        repairLoginItem();
        started = true;

        const config = settings.getConfig();
        if (config.autoStart && config.walletAddress) controller.start();
        // Opened by hand: show the window. Opened at sign-in: stay in the tray,
        // unless there is no tray to come back from.
        const loginSettings = process.platform === 'darwin' ? app.getLoginItemSettings() : null;
        if (!tray.available || !startedHidden(process.argv, loginSettings)) statusWindow.show();
    }

    process.on('uncaughtException', (error) => onUnexpectedError('uncaught_exception', error));
    process.on('unhandledRejection', (reason) => onUnexpectedError('unhandled_rejection', reason));

    app.on('before-quit', () => {
        isQuitting = true;
        if (tickTimer) clearTimer(tickTimer);
        tickTimer = null;
        if (statusWindow) statusWindow.flush();
        if (controller) controller.dispose();
        // A second copy that only hands over to the running one never started.
        if (started) logger.info('app_quit');
    });
    // A tray app keeps running when its window is closed.
    app.on('window-all-closed', () => {});
    app.on('activate', () => {
        if (statusWindow) statusWindow.show();
    });
    app.on('child-process-gone', (_event, details) => {
        logger.warn('child_process_gone', { type: details && details.type, reason: details && details.reason });
    });

    // Single-instance lock: an "open at login" tray app must not spawn a second
    // instance (second tray icon + second worker + duplicate pool connection).
    if (!app.requestSingleInstanceLock()) {
        app.quit();
        return;
    }
    app.on('second-instance', () => {
        logger.info('second_instance');
        if (statusWindow) statusWindow.show();
    });
    boot().catch((error) => onUnexpectedError('startup_failed', error));
}

module.exports = { PRODUCT_NAME, APP_ID, CONTENT_SECURITY_POLICY, SHARE_LOG, startApp };
