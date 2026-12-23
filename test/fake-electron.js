// Stand-ins for the parts of Electron, of the process object and of
// worker_threads that lib/app.js touches, so the whole main process can be
// started in plain Node and driven like the real one.
//
// The fakes copy the observable behaviour the app depends on (events fired by
// show/hide/setBounds, IPC arguments copied by structured clone, the quit
// sequence), not Electron's internals.
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
// The work area of the display the layout defect was first seen on (150 % scaling).
const WORK_AREA = Object.freeze({ x: 0, y: 0, width: 1707, height: 1019 });

function createFakeTimers() {
    const pending = [];
    return {
        pending,
        setTimeout(callback, delay) {
            const timer = { callback, delay };
            pending.push(timer);
            return timer;
        },
        clearTimeout(timer) {
            const index = pending.indexOf(timer);
            if (index >= 0) pending.splice(index, 1);
        },
        /**
         * Run every pending timer with this delay; those scheduled meanwhile
         * stay pending. Returns how many ran.
         */
        fire(delay) {
            let ran = 0;
            for (const timer of pending.filter((candidate) => candidate.delay === delay)) {
                const index = pending.indexOf(timer);
                if (index < 0) continue; // cancelled by a callback that ran before it
                pending.splice(index, 1);
                timer.callback();
                ran++;
            }
            return ran;
        },
    };
}

/**
 * @param {object} options
 * @param {string} options.userData              directory for config.json, state.json and logs
 * @param {string} [options.platform]
 * @param {boolean} [options.isPackaged]
 * @param {boolean} [options.defaultApp]   started as `electron <folder>`; by default every unpackaged run is
 * @param {string[]} [options.argv]
 * @param {object} [options.env]
 * @param {object} [options.envFile]             variables a .env file would define (absent: no file)
 * @param {object} [options.switches]            command-line switches, e.g. { 'user-data-dir': '...' }
 * @param {string} [options.locale]
 * @param {boolean} [options.singleInstance]     false: another instance already runs
 * @param {boolean} [options.trayWorks]
 * @param {boolean} [options.notificationsSupported]
 * @param {boolean} [options.wasOpenedAtLogin]   macOS login launch
 * @param {string|null} [options.loginCommand]   command line already registered to run at sign-in
 * @param {Promise} [options.ready]              what app.whenReady() returns
 */
function createFakeElectron(options) {
    const {
        userData, platform = process.platform, isPackaged = false, defaultApp = !isPackaged, argv = ['electron', '.'], env = {}, envFile,
        switches = {}, locale = 'en-US', singleInstance = true, trayWorks = true, notificationsSupported = true,
        wasOpenedAtLogin = false, loginCommand = null, ready = Promise.resolve(),
    } = options;
    // Windows: Electron writes `path args...` to the Run key, unquoted as given.
    const commandLine = (settings) => [settings.path === undefined ? fakeProcess.execPath : settings.path,
        ...(settings.args || [])].join(' ');
    let registeredCommand = loginCommand;
    const windows = [];
    const trays = [];
    const notifications = [];
    const workers = [];
    const record = {
        appUserModelId: null, appliedSwitches: [], applicationMenu: undefined, quits: 0, exits: [],
        loginItems: [], errorBoxes: [], openedPaths: [], envFiles: [], stderr: [], session: {},
    };
    const ipc = { handlers: new Map(), listeners: new Map() };
    const timers = createFakeTimers();

    class WebContents extends EventEmitter {
        constructor() {
            super();
            this.url = '';
            this.sent = [];
            this.destroyed = false;
            this.pageListeners = {};
        }
        send(channel, payload) {
            // Copied like real IPC: the page never shares objects with the main process.
            const copy = structuredClone(payload);
            this.sent.push([channel, copy]);
            for (const listener of this.pageListeners[channel] || []) listener({}, structuredClone(copy));
        }
        isDestroyed() { return this.destroyed; }
        isCrashed() { return false; }
        getURL() { return this.url; }
        setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
    }

    class BrowserWindow extends EventEmitter {
        constructor(windowOptions) {
            super();
            this.options = windowOptions;
            this.bounds = { x: windowOptions.x, y: windowOptions.y, width: windowOptions.width, height: windowOptions.height };
            this.visible = false;
            this.focused = false; // show() gives the window the keyboard, showInactive() does not
            this.destroyed = false;
            this.reloads = 0;
            this.webContents = new WebContents();
            windows.push(this);
        }
        loadFile(file) {
            this.file = file;
            this.webContents.url = pathToFileURL(file).href;
            return Promise.resolve();
        }
        getBounds() { return { ...this.bounds }; }
        setBounds(bounds) {
            const moved = bounds.x !== this.bounds.x || bounds.y !== this.bounds.y;
            this.bounds = { ...bounds };
            if (moved) this.emit('move');
        }
        show() {
            this.focused = true;
            this.showInactive();
        }
        showInactive() {
            if (this.visible) return;
            this.visible = true;
            this.emit('show');
        }
        hide() {
            this.focused = false;
            if (!this.visible) return;
            this.visible = false;
            this.emit('hide');
        }
        isVisible() { return this.visible; }
        isDestroyed() { return this.destroyed; }
        reload() { this.reloads++; }
        /** What the window manager (or app.quit) does: ask, then destroy unless prevented. */
        close() {
            const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
            this.emit('close', event);
            if (event.defaultPrevented) return;
            this.destroyed = true;
            this.visible = false;
            this.webContents.destroyed = true;
            this.emit('closed');
        }
        /** The user drags the window by its header. */
        dragTo(x, y) {
            this.bounds = { ...this.bounds, x, y };
            this.emit('move');
        }
    }

    class Tray extends EventEmitter {
        constructor(image) {
            super();
            if (!trayWorks) throw new Error('No system tray on this desktop');
            this.image = image;
            this.toolTips = [];
            trays.push(this);
        }
        setToolTip(text) { this.toolTips.push(text); }
        setContextMenu(menu) { this.menu = menu; }
        isDestroyed() { return false; }
        /** Labels of the current menu, separators left out. */
        labels() { return this.menu.template.filter((item) => item.label).map((item) => item.label); }
        clickItem(label) { this.menu.template.find((item) => item.label === label).click(); }
    }

    class Notification extends EventEmitter {
        static isSupported() { return notificationsSupported; }
        constructor(notificationOptions) {
            super();
            this.options = notificationOptions;
            this.shown = false;
            notifications.push(this);
        }
        show() { this.shown = true; }
    }

    class App extends EventEmitter {
        constructor() {
            super();
            this.isPackaged = isPackaged;
            this.name = 'Electron';
            this.paths = { userData, logs: path.join(userData, 'logs') };
            this.commandLine = {
                getSwitchValue: (name) => switches[name] || '',
                appendSwitch: (name) => { record.appliedSwitches.push(name); },
            };
        }
        setAppUserModelId(id) { record.appUserModelId = id; }
        setPath(name, value) { this.paths[name] = value; }
        setAppLogsPath(value) { this.paths.logs = value; }
        getPath(name) { return this.paths[name]; }
        getVersion() { return '1.2.3'; }
        getLocale() { return locale; }
        whenReady() { return ready; }
        requestSingleInstanceLock() { return singleInstance; }
        setLoginItemSettings(settings) {
            record.loginItems.push(settings);
            registeredCommand = settings.openAtLogin ? commandLine(settings) : null;
        }
        getLoginItemSettings(settings = {}) {
            return { wasOpenedAtLogin, openAtLogin: registeredCommand !== null && registeredCommand === commandLine(settings) };
        }
        exit(code) { record.exits.push(code); }
        quit() {
            record.quits++;
            this.emit('before-quit', {});
            for (const win of windows) win.close();
        }
    }

    class Worker extends EventEmitter {
        constructor(file, workerOptions) {
            super();
            this.file = file;
            this.workerData = workerOptions.workerData;
            this.posted = [];
            this.terminated = false;
            workers.push(this);
        }
        postMessage(message) { this.posted.push(message); }
        terminate() {
            this.terminated = true;
            return Promise.resolve(0);
        }
    }

    const fakeProcess = Object.assign(new EventEmitter(), {
        platform,
        // Electron sets it to true for `electron <folder>` and not at all otherwise.
        defaultApp: defaultApp ? true : undefined,
        argv,
        env: { ...env },
        execPath: platform === 'win32' ? 'C:\\Program Files\\Moonshot Miner\\Moonshot Miner.exe' : '/opt/Moonshot Miner/moonshot-miner',
        versions: { electron: '45.0.0' },
        arch: 'x64',
        stderr: { write: (text) => { record.stderr.push(text); } },
        loadEnvFile(file) {
            record.envFiles.push(file);
            if (!envFile) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
            // Like Node: variables that are already set win over the file.
            for (const [name, value] of Object.entries(envFile)) {
                if (fakeProcess.env[name] === undefined) fakeProcess.env[name] = value;
            }
        },
    });

    const electron = {
        app: new App(),
        BrowserWindow,
        Tray,
        Notification,
        Menu: {
            buildFromTemplate: (template) => ({ template }),
            setApplicationMenu: (menu) => { record.applicationMenu = menu; },
        },
        ipcMain: {
            handle: (channel, handler) => { ipc.handlers.set(channel, handler); },
            on: (channel, listener) => { ipc.listeners.set(channel, listener); },
        },
        screen: Object.assign(new EventEmitter(), {
            getAllDisplays: () => [{ workArea: WORK_AREA }],
            getPrimaryDisplay: () => ({ workArea: WORK_AREA }),
            getDisplayMatching: () => ({ workArea: WORK_AREA }),
        }),
        nativeImage: {
            createFromPath: (file) => ({ file, isEmpty: () => false }),
            createEmpty: () => ({ isEmpty: () => true }),
        },
        session: {
            defaultSession: {
                webRequest: { onHeadersReceived: (hook) => { record.session.headers = hook; } },
                setPermissionRequestHandler: (handler) => { record.session.permissionRequest = handler; },
                setPermissionCheckHandler: (handler) => { record.session.permissionCheck = handler; },
            },
        },
        dialog: { showErrorBox: (title, content) => { record.errorBoxes.push({ title, content }); } },
        shell: {
            openPath: async (target) => {
                record.openedPaths.push(target);
                return '';
            },
        },
    };

    /**
     * The renderer side of IPC for one window, shaped like Electron's
     * ipcRenderer. `senderUrl` lets a test pretend to be another page.
     */
    function ipcRendererFor(win, senderUrl) {
        const event = () => ({ sender: win.webContents, senderFrame: { url: senderUrl || win.webContents.getURL() } });
        return {
            invoke: async (channel, ...args) => {
                const handler = ipc.handlers.get(channel);
                if (!handler) throw new Error(`No handler registered for '${channel}'`);
                return structuredClone(await handler(event(), ...structuredClone(args)));
            },
            send: (channel, ...args) => {
                const listener = ipc.listeners.get(channel);
                if (listener) listener(event(), ...structuredClone(args));
            },
            on: (channel, listener) => {
                const list = win.webContents.pageListeners;
                list[channel] = [...(list[channel] || []), listener];
            },
        };
    }

    /** Run the real preload.js for a window and return what it exposes to the page. */
    function loadPreload(win, senderUrl) {
        const exposed = {};
        const context = {
            require(id) {
                if (id !== 'electron') throw new Error(`A sandboxed preload cannot require '${id}'`);
                return {
                    contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
                    ipcRenderer: ipcRendererFor(win, senderUrl),
                };
            },
        };
        vm.createContext(context);
        const file = path.join(ROOT, 'preload.js');
        vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
        return exposed;
    }

    return {
        electron, process: fakeProcess, Worker, timers, record, ipc, windows, trays, notifications, workers,
        ipcRendererFor, loadPreload,
    };
}

module.exports = { ROOT, WORK_AREA, createFakeElectron, createFakeTimers };
