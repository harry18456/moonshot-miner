// Fakes and helpers for the status-window tests: Electron's BrowserWindow and
// screen kept in memory, timers that only run when a case fires them, and one
// "world" per case with everything around the status window faked. The fakes
// report a 'move' the way a real window does (synchronously, from inside
// setBounds), so placement can be checked to the pixel without a display.
const assert = require('assert');
const { EventEmitter } = require('events');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const {
    WIDTH, INITIAL_HEIGHT, MAX_HEIGHT, SAVE_DELAY_MS, createStatusWindow,
} = require('../lib/status-window');

const rect = (x, y, width, height) => ({ x, y, width, height });

// The display the off-screen settings panel was found on: 2560x1600 at 150 %.
const WORK = rect(0, 0, 1707, 1019);
const MAIN = { id: 1, bounds: rect(0, 0, 1707, 1067), workArea: WORK };
// A second monitor to the left of the primary one.
const LEFT_WORK = rect(-1920, 0, 1920, 1040);
const LEFT = { id: 2, bounds: rect(-1920, 0, 1920, 1080), workArea: LEFT_WORK };
// The primary display again, with the taskbar on its top edge.
const TOP_BAR = { id: 1, bounds: rect(0, 0, 1707, 1067), workArea: rect(0, 48, 1707, 1019) };
// A monitor turned upright: the only one tall enough for MAX_HEIGHT.
const TALL_WORK = rect(0, 0, 1440, 2520);
const TALL = { id: 3, bounds: rect(0, 0, 1440, 2560), workArea: TALL_WORK };
const DISPLAY_EVENTS = ['display-metrics-changed', 'display-added', 'display-removed'];

const MARGIN = 20;
// Content heights the page reports: normal view, settings panel open, minimal mode.
const SMALL = 195;
const SETTINGS = 492;
const MINIMAL = 112;
// The default position keeps this left edge and this bottom edge on WORK.
const DOCK_X = WORK.width - WIDTH - MARGIN;
const DOCK_BOTTOM = WORK.height - MARGIN;
const CORNER = rect(DOCK_X, DOCK_BOTTOM - INITIAL_HEIGHT, WIDTH, INITIAL_HEIGHT);
const NOT_NUMBERS = [NaN, Infinity, -Infinity, '492', null, undefined, {}, [492], true];

// Never created on disk: the module only compares paths. The space and the
// non-ASCII folder are what Chromium and Node percent-encode differently.
const APP_DIR = path.join(os.tmpdir(), 'moonshot app 礦工');
const PAGE = path.join(APP_DIR, 'index.html');
const PRELOAD = path.join(APP_DIR, 'preload.js');
const PAGE_URL = pathToFileURL(PAGE).href;
const fileUrl = (...parts) => pathToFileURL(path.join(...parts)).href;

const bottomOf = (bounds) => bounds.y + bounds.height;
const rightOf = (bounds) => bounds.x + bounds.width;
const isInside = (bounds, area) => bounds.x >= area.x && bounds.y >= area.y
    && rightOf(bounds) <= rightOf(area) && bottomOf(bounds) <= bottomOf(area);

function assertInside(bounds, area, message) {
    assert.ok(isInside(bounds, area), `${message}: ${JSON.stringify(bounds)} is not inside ${JSON.stringify(area)}`);
}

function overlapArea(a, b) {
    const width = Math.min(rightOf(a), rightOf(b)) - Math.max(a.x, b.x);
    const height = Math.min(bottomOf(a), bottomOf(b)) - Math.max(a.y, b.y);
    return width > 0 && height > 0 ? width * height : 0;
}

const centreDistance = (a, b) => Math.hypot(
    (a.x + a.width / 2) - (b.x + b.width / 2), (a.y + a.height / 2) - (b.y + b.height / 2));

// --- Fakes -------------------------------------------------------------------
const preventable = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } });

// Electron refuses a Rectangle with fractions ("conversion failure").
function wholePixels(bounds) {
    for (const key of ['x', 'y', 'width', 'height']) {
        assert.ok(Number.isInteger(bounds[key]), `${key} must be a whole number, got ${bounds[key]}`);
    }
    return rect(bounds.x, bounds.y, bounds.width, bounds.height);
}

class FakeWebContents extends EventEmitter {
    constructor() {
        super();
        Object.assign(this, { destroyed: false, crashed: false, url: '', sent: [], openHandler: null });
    }

    isCrashed() {
        if (this.destroyed) throw new Error('Object has been destroyed');
        return this.crashed;
    }

    // Electron throws on a destroyed object, so a missing guard cannot go unnoticed.
    send(channel, payload) {
        if (this.destroyed) throw new Error('Object has been destroyed');
        this.sent.push([channel, payload]);
    }

    isDestroyed() { return this.destroyed; }
    getURL() { return this.url; }
    setWindowOpenHandler(handler) { this.openHandler = handler; }
}

class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
        super();
        Object.assign(this, {
            options,
            bounds: wholePixels(options),
            visible: options.show !== false,
            focused: false, // show() gives the window the keyboard, showInactive() does not
            destroyed: false,
            // What getBounds() adds to what setBounds() was given: on scaled
            // displays the two can disagree by a pixel or two.
            skew: { x: 0, y: 0 },
            moves: 0, boundsCalls: 0, reloads: 0, shownAt: [], loaded: [],
            webContents: new FakeWebContents(),
        });
    }

    // Like Electron, every method but isDestroyed() throws once the window is gone.
    alive() {
        if (this.destroyed) throw new Error('Object has been destroyed');
        return this;
    }

    setBounds(bounds) {
        const moved = bounds.x !== this.alive().bounds.x || bounds.y !== this.bounds.y;
        this.bounds = wholePixels(bounds);
        this.boundsCalls++;
        if (moved) this.userDrags(bounds.x, bounds.y);
    }

    getBounds() {
        return { ...this.alive().bounds, x: this.bounds.x + this.skew.x, y: this.bounds.y + this.skew.y };
    }

    setVisible(visible) {
        if (visible) this.shownAt.push({ ...this.alive().bounds });
        if (visible === this.alive().visible) return;
        this.visible = visible;
        this.emit(visible ? 'show' : 'hide');
    }

    show() {
        this.focused = true;
        this.setVisible(true);
    }

    showInactive() { this.setVisible(true); }

    hide() {
        this.focused = false;
        this.setVisible(false);
    }

    isVisible() { return this.alive().visible; }
    isDestroyed() { return this.destroyed; }
    reload() {
        this.alive().reloads++;
        this.webContents.crashed = false;
    }

    loadFile(file) {
        this.loaded.push(file);
        return Promise.resolve();
    }

    // From here on: the user or the operating system acting on the window.
    userDrags(x, y) {
        this.bounds = { ...this.bounds, x, y };
        this.moves++;
        this.emit('move');
    }

    // To the app a move by the operating system looks exactly like a drag.
    systemMoves(x, y) { this.userDrags(x, y); }

    // The page's process dies, as Electron reports it.
    pageCrashes(reason = 'crashed') {
        this.webContents.crashed = true;
        this.webContents.emit('render-process-gone', {}, { reason, exitCode: 1 });
    }

    userCloses() {
        const event = preventable();
        this.emit('close', event);
        if (!event.defaultPrevented) this.destroy();
        return event;
    }

    destroy() {
        this.destroyed = true;
        this.webContents.destroyed = true;
        this.emit('closed');
    }
}

function fakeScreen(displays) {
    const screen = new EventEmitter();
    return Object.assign(screen, {
        displays: [...displays], // the first one is the primary display
        getAllDisplays: () => [...screen.displays],
        getPrimaryDisplay: () => screen.displays[0],
        // Electron: "the display that most closely intersects the provided bounds".
        getDisplayMatching: (bounds) => [...screen.displays].sort((a, b) => (
            (overlapArea(bounds, b.bounds) - overlapArea(bounds, a.bounds))
            || (centreDistance(bounds, a.bounds) - centreDistance(bounds, b.bounds))))[0],
    });
}

// Timers that only run when a case fires them. The handle is an object, like
// Node's, so it is truthy the way the real one is.
function fakeTimers() {
    const timers = [];
    const pending = (delay) => timers.filter((timer) => timer.waiting && timer.delay === delay);
    function fire(timer) {
        assert.ok(timer.waiting, 'the timer was already cancelled or fired');
        timer.waiting = false;
        timer.callback();
    }
    return {
        setTimer: (callback, delay) => timers[timers.push({ callback, delay, waiting: true }) - 1],
        clearTimer: (timer) => Object.assign(timer || {}, { waiting: false }),
        pending,
        fire,
        fireAll: (delay) => pending(delay).forEach(fire),
    };
}

// One status window with everything around it faked. `displays` lists the
// connected displays (primary first), `saved` is what loadPosition() returns,
// `loadFile` replaces the fake window's, `deps` overrides single dependencies.
function setup({ displays = [MAIN], saved, loadFile, deps = {} } = {}) {
    const world = {
        timers: fakeTimers(),
        screen: fakeScreen(displays),
        windows: [],
        stored: saved,
        savedPositions: [], visibility: [], logged: [],
        quitting: false,
        get win() { return world.windows[world.windows.length - 1]; },
    };
    const Window = class extends FakeBrowserWindow {
        constructor(options) {
            super(options);
            world.windows.push(this);
        }
    };
    if (loadFile) Window.prototype.loadFile = loadFile;
    const log = (level) => (event, fields) => world.logged.push({ level, event, fields });
    world.statusWindow = createStatusWindow({
        BrowserWindow: Window,
        screen: world.screen,
        preloadPath: PRELOAD,
        pagePath: PAGE,
        devTools: false,
        loadPosition: () => world.stored,
        savePosition: (position) => {
            world.savedPositions.push(position);
            world.stored = position;
        },
        isQuitting: () => world.quitting,
        onVisibility: (visible) => world.visibility.push(visible),
        logger: { error: log('error'), warn: log('warn'), info: log('info') },
        setTimer: world.timers.setTimer,
        clearTimer: world.timers.clearTimer,
        ...deps,
    });
    return world;
}

// A window that exists but has not been asked to show yet.
function created(options) {
    const world = setup(options);
    world.statusWindow.create();
    return world;
}

// A window that is on screen at the height of the normal view, as after start-up.
function opened(options) {
    const world = created(options);
    world.statusWindow.show();
    world.statusWindow.setContentHeight(SMALL);
    return world;
}

// Where the window is once the page has reported a content height.
function boundsAt(world, height) {
    world.statusWindow.setContentHeight(height);
    return world.win.getBounds();
}

// Everything written to disk once the save delay has run out.
function savedAfterDelay(world) {
    world.timers.fireAll(SAVE_DELAY_MS);
    return world.savedPositions;
}

// Runs every case. A failing case does not stop the ones after it (one defect
// must not hide another); the error names each case that failed.
async function runCases(cases, group) {
    const failures = [];
    for (const testCase of cases) {
        try {
            await testCase();
        } catch (error) {
            failures.push({ name: testCase.name, error });
        }
    }
    if (failures.length === 0) return;
    const lines = failures.map(({ name, error }) => `  - ${name}: ${String(error && error.message).split('\n')[0]}`);
    const summary = new Error(`${failures.length} of ${cases.length} ${group} cases failed\n${lines.join('\n')}`);
    summary.stack = failures.map(({ name, error }) => `[${name}] ${error && error.stack}`).join('\n');
    throw summary;
}

module.exports = {
    runCases,
    rect, WORK, MAIN, LEFT_WORK, LEFT, TOP_BAR, TALL_WORK, TALL, DISPLAY_EVENTS, MARGIN, SMALL, SETTINGS, MINIMAL, DOCK_X, DOCK_BOTTOM, CORNER, NOT_NUMBERS, APP_DIR, PAGE, PRELOAD, PAGE_URL, fileUrl, bottomOf, rightOf, isInside, assertInside, overlapArea, centreDistance, preventable, wholePixels, FakeWebContents, FakeBrowserWindow, fakeScreen, fakeTimers, setup, created, opened, boundsAt, savedAfterDelay,
};
