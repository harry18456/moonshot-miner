// The small always-on-top status window: creation, placement, and the rule
// that only this window may talk to the main process.
//
// Electron's classes are injected so the placement behaviour can be tested
// with fakes. The maths itself lives in ./window-geometry.

const path = require('path');
const { fileURLToPath } = require('url');
const geometry = require('./window-geometry');

const WIDTH = 350;
const INITIAL_HEIGHT = 200;
const MIN_HEIGHT = 80;
const MAX_HEIGHT = 2000;
const SAVE_DELAY_MS = 500;
// setBounds() and getBounds() can disagree by a pixel on scaled displays.
const MOVE_TOLERANCE = 2;
// A crashed page is reloaded, but not in a loop: at most this often...
const MAX_RELOADS = 3;
// ...within this time.
const RELOAD_WINDOW_MS = 60000;
// Around a change of the displays the operating system moves windows by
// itself, a moment before or after it tells the app. Such a move is not a drag.
const DISPLAY_SETTLE_MS = 1500;
// The window is first shown once the page has reported its size, so it never
// appears empty or at the wrong height. If the page stays silent this long,
// the window is shown anyway: something visible beats an app nobody can find.
const READY_TIMEOUT_MS = 3000;
// The part of the window that exists at every content height: placement
// decisions look at this strip next to the kept edge (see ./window-geometry).
const STRIP = Object.freeze({ width: WIDTH, height: MIN_HEIGHT });

// What the window is built with, at the bounds it starts with.
function windowOptions(bounds, { preloadPath, devTools }) {
    return {
        ...bounds,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        // The window follows its content; a transparent window cannot be
        // resized reliably by hand on every platform anyway.
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        show: false,
        title: 'Moonshot Miner',
        webPreferences: {
            preload: preloadPath,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            devTools,
            spellcheck: false,
        },
    };
}

/**
 * @param {object} deps
 * @param {Function} deps.BrowserWindow   Electron's BrowserWindow class
 * @param {object} deps.screen            Electron's screen module
 * @param {string} deps.preloadPath
 * @param {string} deps.pagePath          absolute path of index.html
 * @param {boolean} deps.devTools         allow DevTools (development only)
 * @param {() => unknown} deps.loadPosition          saved { x, y, anchor }
 * @param {(position: object) => void} deps.savePosition
 * @param {() => boolean} deps.isQuitting
 * @param {(visible: boolean) => void} [deps.onVisibility]
 * @param {{ error: Function, warn: Function, info: Function }} deps.logger
 * @param {Function} [deps.setTimer]
 * @param {Function} [deps.clearTimer]
 * @param {() => number} [deps.now]       epoch ms
 */
function createStatusWindow(deps) {
    const {
        BrowserWindow, screen, preloadPath, pagePath, devTools,
        loadPosition, savePosition, isQuitting, onVisibility = () => {}, logger,
        setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now,
    } = deps;
    const pageFile = path.resolve(pagePath);

    // Compared as file paths, not as URL text: Chromium and Node do not
    // percent-encode every character alike (a user name with a space or
    // non-ASCII letters is enough), and Windows paths ignore case.
    function isAppPage(url) {
        try {
            const file = path.resolve(fileURLToPath(url));
            return process.platform === 'win32' ? file.toLowerCase() === pageFile.toLowerCase() : file === pageFile;
        } catch (_) {
            return false; // not a file: URL at all
        }
    }

    let win = null;
    // Where the user (or the default) put the window: { x, y, anchor }, with y
    // the edge that stays put when the height changes (see ./window-geometry).
    let spot = null;
    let applied = null; // last bounds this module set, to tell our moves from the user's
    let contentHeight = INITIAL_HEIGHT;
    let saveTimer = null;
    let readyTimer = null;
    let recentReloads = []; // times of the latest reloads after a crash
    let listening = false;
    let ready = false; // the window may be shown: the page has its size, or took too long
    // A show that waits for the page: null, or whether it may take the keyboard.
    let showRequested = null;
    let loadStartedAt = 0; // when the page last began to load
    let pageReported = false; // ...and whether it has reported its size since
    let displaysChangedAt = -Infinity;
    // The latest run of moves that looked like a drag: when it last moved, and
    // the spot the window had before the run began.
    let drag = null;

    const alive = () => !!win && !win.isDestroyed();
    const workAreaOf = (bounds) => screen.getDisplayMatching(bounds).workArea;

    // The window at its spot, for the current content height, moved fully onto
    // the display nearest to that spot. The display is chosen by the kept
    // strip, so a tall panel never pulls the window over to a neighbouring
    // monitor.
    function boundsNow() {
        const workArea = workAreaOf(geometry.keptStrip(spot, STRIP));
        return geometry.placeAt(spot, { width: WIDTH, height: contentHeight }, workArea);
    }

    function fit() {
        if (!alive()) return;
        applied = boundsNow();
        win.setBounds(applied);
    }

    function saveNow() {
        if (saveTimer) clearTimer(saveTimer);
        saveTimer = null;
        savePosition(geometry.positionToSave(spot));
    }

    // A drag produces a stream of move events: write once it has settled.
    function scheduleSave() {
        if (saveTimer) clearTimer(saveTimer);
        saveTimer = setTimer(saveNow, SAVE_DELAY_MS);
    }

    function onMove() {
        if (!alive()) return;
        const bounds = win.getBounds();
        const ours = applied
            && Math.abs(bounds.x - applied.x) <= MOVE_TOLERANCE
            && Math.abs(bounds.y - applied.y) <= MOVE_TOLERANCE;
        // Nobody drags a window that is not on screen. Whatever moved it, it
        // is put in its place again before it is shown (see reveal).
        if (ours || !win.isVisible()) return;
        const time = now();
        if (time - displaysChangedAt < DISPLAY_SETTLE_MS) {
            fit(); // the system rearranging windows for the new displays
            return;
        }
        // The user dragged the window: this is its new spot. A drag is never
        // corrected while it may still be going on; a window dropped partly off
        // screen is brought back the next time its content changes size.
        const sameRun = drag && time - drag.at < DISPLAY_SETTLE_MS;
        drag = { at: time, spotBefore: sameRun ? drag.spotBefore : spot };
        spot = geometry.spotOf(bounds, geometry.pickAnchor(bounds, workAreaOf(bounds)));
        applied = bounds;
        scheduleSave();
    }

    // A monitor was unplugged or changed resolution: show the window on the
    // screen there is now. Its spot is kept, so it is back in its place when
    // the monitor or the resolution is.
    function onDisplayChange() {
        const time = now();
        displaysChangedAt = time;
        if (drag && time - drag.at < DISPLAY_SETTLE_MS) {
            // What looked like a drag was the system making room for this
            // change. The price: a real drag that ends in the same moment is
            // taken back too, and has to be made again.
            spot = drag.spotBefore;
            scheduleSave(); // the other spot may be on disk already
        }
        drag = null;
        fit();
    }

    function onRendererGone(event, details) {
        const reason = details && details.reason;
        logger.error('renderer_gone', { reason });
        if (isQuitting() || reason === 'clean-exit' || !alive()) return;
        const time = now();
        recentReloads = recentReloads.filter((at) => time - at < RELOAD_WINDOW_MS);
        if (recentReloads.length >= MAX_RELOADS) return;
        recentReloads = [...recentReloads, time];
        reloadPage(time);
    }

    function reloadPage(time) {
        loadStartedAt = time;
        pageReported = false;
        win.reload();
    }

    // A page that crashed too often is no longer reloaded by itself, and the
    // window stays empty. Someone asking for the window is a reason to try again.
    function reviveDeadPage() {
        const page = win.webContents;
        if (!page.isDestroyed() && page.isCrashed()) reloadPage(now());
    }

    // A window the user asked for takes the keyboard. One that comes up by
    // itself does not: whoever is typing elsewhere would type into it.
    function reveal(focus) {
        fit(); // whatever happened to the screen meanwhile, showing shows something
        if (focus) win.show();
        else win.showInactive();
    }

    function cancelReadyTimer() {
        if (readyTimer) clearTimer(readyTimer);
        readyTimer = null;
    }

    function markReady() {
        cancelReadyTimer();
        if (!alive()) return; // destroyed, and 'closed' has not arrived yet
        ready = true;
        if (showRequested) reveal(showRequested.focus);
        showRequested = null;
    }

    // The page stayed silent for READY_TIMEOUT_MS. The window may now be shown
    // empty, and the log is the only place that can say why.
    function onReadyTimeout() {
        readyTimer = null;
        if (!alive()) return;
        logger.warn('window_not_ready', { waitedMs: READY_TIMEOUT_MS });
        markReady();
    }

    // Connects a newly built window to this module. Its events can still arrive
    // after a newer window has replaced it, so each handler knows its window.
    function wire(built) {
        // Lock the renderer to the local page: no popups, no navigation.
        built.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        built.webContents.on('will-navigate', (event) => event.preventDefault());
        built.webContents.on('render-process-gone', onRendererGone);

        built.on('close', (event) => {
            // Closing hides to the tray; only a real quit destroys the window.
            if (isQuitting()) return;
            event.preventDefault();
            built.hide();
        });
        built.on('closed', () => {
            if (win !== built) return;
            win = null;
            cancelReadyTimer();
        });
        built.on('move', onMove);
        built.on('show', () => onVisibility(true));
        built.on('hide', () => onVisibility(false));
    }

    function listenToScreen() {
        if (listening) return;
        listening = true;
        for (const name of ['display-metrics-changed', 'display-added', 'display-removed']) {
            screen.on(name, onDisplayChange);
        }
    }

    function create() {
        if (alive()) return; // there is only ever one status window
        ready = false;
        pageReported = false;
        loadStartedAt = now();
        cancelReadyTimer();
        spot = geometry.initialSpot({
            saved: loadPosition(),
            strip: STRIP,
            workAreas: screen.getAllDisplays().map((display) => display.workArea),
            primaryWorkArea: screen.getPrimaryDisplay().workArea,
        }).spot;
        applied = boundsNow();

        win = new BrowserWindow(windowOptions(applied, { preloadPath, devTools }));
        wire(win);
        listenToScreen();
        win.loadFile(pagePath).catch((error) => logger.error('window_load_failed', { error }));
        readyTimer = setTimer(onReadyTimeout, READY_TIMEOUT_MS);
    }

    function show({ focus = true } = {}) {
        if (!alive()) create();
        else reviveDeadPage();
        if (ready) reveal(focus);
        // Of two requests that wait for the page, the user's own counts.
        else showRequested = { focus: focus || (showRequested !== null && showRequested.focus) };
    }

    return {
        create,
        show,
        hide() {
            showRequested = null;
            if (alive()) win.hide();
        },
        toggle() {
            if (alive() && win.isVisible()) win.hide();
            else show();
        },
        isVisible: () => alive() && win.isVisible(),
        /** Resize to the height the page reports for its content. */
        setContentHeight(value) {
            const height = geometry.clampContentHeight(value, { min: MIN_HEIGHT, max: MAX_HEIGHT });
            if (height === null || !alive()) return;
            contentHeight = height;
            fit();
            if (!pageReported) {
                pageReported = true;
                logger.info('window_ready', { ms: now() - loadStartedAt });
            }
            markReady();
        },
        send(channel, payload) {
            if (alive() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
        },
        /**
         * True only for IPC that comes from this window showing the app's own page.
         * (Electron security checklist: validate the sender of every IPC message.)
         */
        isTrustedSender(event) {
            if (!alive() || !event || event.sender !== win.webContents) return false;
            try {
                // No frame: it navigated or was destroyed since it sent the
                // message. What the window shows now says nothing about it.
                const frame = event.senderFrame;
                return !!frame && isAppPage(frame.url);
            } catch (_) {
                return false; // the frame is gone
            }
        },
        /** Write a position change that is still waiting for its delay (app shutdown). */
        flush() {
            if (saveTimer) saveNow();
        },
    };
}

module.exports = {
    WIDTH, INITIAL_HEIGHT, MIN_HEIGHT, MAX_HEIGHT, SAVE_DELAY_MS, READY_TIMEOUT_MS, MAX_RELOADS, RELOAD_WINDOW_MS,
    DISPLAY_SETTLE_MS,
    createStatusWindow,
};
