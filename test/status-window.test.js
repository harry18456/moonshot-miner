// Behavioural tests for lib/status-window.js, driven through createStatusWindow()
// with the fakes of ./status-window-harness, so placement, anchoring and the
// drag/save rules are checked to the pixel without a display.
// What the window does when its surroundings change (displays, a crashed page)
// is in status-window-recovery.test.js.
const assert = require('assert');
const path = require('path');
const {
    WIDTH, INITIAL_HEIGHT, MIN_HEIGHT, MAX_HEIGHT, SAVE_DELAY_MS, READY_TIMEOUT_MS,
} = require('../lib/status-window');
const {
    rect, WORK, MAIN, LEFT, TOP_BAR, TALL_WORK, TALL, DISPLAY_EVENTS, MARGIN, SMALL, SETTINGS, MINIMAL,
    DOCK_X, DOCK_BOTTOM, CORNER, NOT_NUMBERS, APP_DIR, PAGE, PRELOAD, PAGE_URL, fileUrl,
    bottomOf, rightOf, isInside, assertInside, preventable, FakeWebContents,
    setup, created, opened, boundsAt, savedAfterDelay, runCases,
} = require('./status-window-harness');

// --- Creation ----------------------------------------------------------------
function createsOneLockedDownWindow() {
    const world = setup();
    assert.strictEqual(world.windows.length, 0, 'nothing is built before create()');
    world.statusWindow.create();
    assert.strictEqual(world.windows.length, 1);
    const { options, webContents } = world.win;
    const expected = {
        frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, resizable: false, show: false,
        width: WIDTH, height: INITIAL_HEIGHT,
    };
    for (const [key, value] of Object.entries(expected)) assert.strictEqual(options[key], value, key);
    // The renderer gets no Node.js, whatever the page does.
    const prefs = { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: PRELOAD, devTools: false };
    for (const [key, value] of Object.entries(prefs)) assert.strictEqual(options.webPreferences[key], value, key);
    assert.deepStrictEqual(world.win.loaded, [PAGE], 'the page file is loaded once');
    assert.strictEqual(world.statusWindow.isVisible(), false);
    world.statusWindow.create();
    assert.strictEqual(world.windows.length, 1, 'there is only ever one status window');
    assert.ok(MIN_HEIGHT < INITIAL_HEIGHT && INITIAL_HEIGHT < MAX_HEIGHT, 'the first height is one the page could report');
    assert.strictEqual(created({ deps: { devTools: true } }).win.options.webPreferences.devTools, true,
        'DevTools follow the flag');

    // Locked to the local page: no popup and no navigation, not even back to the page itself.
    assert.strictEqual(typeof webContents.openHandler, 'function');
    for (const url of ['https://example.com/', 'about:blank', 'file:///etc/passwd', PAGE_URL]) {
        assert.deepStrictEqual(webContents.openHandler({ url }), { action: 'deny' }, `window.open(${url})`);
        const event = preventable();
        webContents.emit('will-navigate', event, url);
        assert.strictEqual(event.defaultPrevented, true, `navigation to ${url}`);
    }
}

async function reportsAPageThatCannotBeLoaded() {
    const failure = new Error('ERR_FILE_NOT_FOUND');
    const world = setup({ loadFile: () => Promise.reject(failure) });
    assert.doesNotThrow(() => world.statusWindow.create());
    // Node reports a rejection nobody handled once the promise jobs have run;
    // during start-up the app treats that as fatal.
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(world.logged.some((entry) => entry.level === 'error' && entry.fields && entry.fields.error === failure),
        'the failure reaches the log');
}

// --- First placement -----------------------------------------------------------
function startsInTheBottomRightCorner() {
    assert.deepStrictEqual(created().win.getBounds(), rect(1337, 799, WIDTH, INITIAL_HEIGHT));
    assert.deepStrictEqual(created({ displays: [MAIN, LEFT] }).win.getBounds(), CORNER, 'the corner of the primary display');
    // A taskbar on the top edge moves the work area, and the corner with it.
    const below = created({ displays: [TOP_BAR] }).win.getBounds();
    assert.strictEqual(rightOf(TOP_BAR.workArea) - rightOf(below), MARGIN);
    assert.strictEqual(bottomOf(TOP_BAR.workArea) - bottomOf(below), MARGIN);
    // A saved position nobody can make sense of is the same as none.
    for (const saved of [null, 'x', 42, [], {}, { x: 100 }, { x: '100', y: 100 }, { x: NaN, y: 100 }, { x: 1e9, y: 100 }]) {
        assert.deepStrictEqual(created({ saved }).win.getBounds(), CORNER, JSON.stringify(saved));
    }
}

function restoresASavedPosition() {
    const top = opened({ saved: { x: 100, y: 100, anchor: 'top' } });
    assert.deepStrictEqual(top.win.getBounds(), rect(100, 100, WIDTH, SMALL));
    assert.deepStrictEqual(boundsAt(top, SETTINGS), rect(100, 100, WIDTH, SETTINGS), 'the saved anchor is kept: top');
    // For a docked window the saved y is its bottom edge.
    const bottom = opened({ saved: { x: 500, y: 995, anchor: 'bottom' } });
    assert.deepStrictEqual(bottom.win.getBounds(), rect(500, 995 - SMALL, WIDTH, SMALL));
    assert.deepStrictEqual(boundsAt(bottom, SETTINGS), rect(500, 995 - SETTINGS, WIDTH, SETTINGS), 'the saved anchor is kept: bottom');
    // A file edited by hand may hold fractions; a window cannot.
    const fractions = opened({ saved: { x: 100.4, y: 100.6, anchor: 'top' } });
    assert.deepStrictEqual(fractions.win.getBounds(), rect(100, 101, WIDTH, SMALL));
}

function restoresOnlyWhenHalfTheWindowIsOnADisplay() {
    const placedAt = (saved, displays = [MAIN]) => created({ displays, saved }).win.getBounds();
    assert.deepStrictEqual(placedAt({ x: -WIDTH / 2, y: 100, anchor: 'top' }), rect(0, 100, WIDTH, INITIAL_HEIGHT),
        'exactly half is enough, and the window is brought fully on screen');
    assert.deepStrictEqual(placedAt({ x: -WIDTH / 2 - 1, y: 100, anchor: 'top' }), CORNER, 'a pixel less than half');
    // Up and down, the strip next to the kept edge decides (the smallest
    // window there can be), not the height the window happens to start with.
    const halfBelow = WORK.height - MIN_HEIGHT / 2;
    assert.deepStrictEqual(placedAt({ x: 100, y: halfBelow, anchor: 'top' }),
        rect(100, WORK.height - INITIAL_HEIGHT, WIDTH, INITIAL_HEIGHT));
    assert.deepStrictEqual(placedAt({ x: 100, y: halfBelow + 1, anchor: 'top' }), CORNER);
    const low = created({ saved: { x: 100, y: halfBelow, anchor: 'top' } });
    assert.deepStrictEqual(boundsAt(low, MIN_HEIGHT), rect(100, WORK.height - MIN_HEIGHT, WIDTH, MIN_HEIGHT),
        'the spot itself was brought on screen, by no more than needed');
    const halfAbove = MIN_HEIGHT / 2;
    assert.deepStrictEqual(placedAt({ x: 100, y: halfAbove, anchor: 'bottom' }), rect(100, 0, WIDTH, INITIAL_HEIGHT));
    assert.deepStrictEqual(placedAt({ x: 100, y: halfAbove - 1, anchor: 'bottom' }), CORNER);
    // The monitor the window was on is no longer connected.
    assert.deepStrictEqual(placedAt({ x: -500, y: 300, anchor: 'top' }), CORNER);
    assert.deepStrictEqual(placedAt({ x: -500, y: 300, anchor: 'top' }, [MAIN, LEFT]), rect(-500, 300, WIDTH, INITIAL_HEIGHT));
}

// One run of the app: the user leaves the window somewhere and quits. The next
// run starts from what was saved and gets the same content height reported.
function boundsAfterRestart(x, y, height) {
    const before = opened();
    before.statusWindow.setContentHeight(height);
    before.win.userDrags(x, y);
    before.statusWindow.flush();
    return boundsAt(opened({ saved: before.stored }), height);
}

function comesBackWhereTheUserLeftIt() {
    const spots = [
        [100, 100, SMALL], [0, 0, SMALL], [1357, 0, SMALL], [900, 500, SMALL],
        [500, 800, SMALL], // docked: 24 px above the taskbar
        [DOCK_X, DOCK_BOTTOM - SMALL, SMALL], [100, 100, SETTINGS], [100, 500, SETTINGS],
        [100, 100, MINIMAL], [700, 600, MINIMAL], [700, WORK.height - MINIMAL - 10, MINIMAL],
    ];
    for (const [x, y, height] of spots) {
        assert.deepStrictEqual(boundsAfterRestart(x, y, height), rect(x, y, WIDTH, height),
            `left at ${x},${y} with a ${height} px page`);
    }
}

// A short window (minimal mode) left a little above the docking zone is fully
// on screen where the user put it, although a window of INITIAL_HEIGHT at the
// same top edge would not be. It must not be nudged upwards by the restart.
function comesBackWhereAShortWindowWasLeftNearTheBottom() {
    for (const [x, y, height] of [[100, 850, MINIMAL], [100, 830, MINIMAL], [100, 880, MIN_HEIGHT]]) {
        assertInside(rect(x, y, WIDTH, height), WORK, 'where the user left it');
        assert.deepStrictEqual(boundsAfterRestart(x, y, height), rect(x, y, WIDTH, height),
            `left at ${x},${y} with a ${height} px page`);
    }
}

// --- Content height --------------------------------------------------------------
function growsUpwardsWhenDockedAtTheBottom() {
    const world = opened();
    const small = world.win.getBounds();
    assert.deepStrictEqual(small, rect(1337, 804, WIDTH, SMALL));
    // The reported defect: the settings panel was pushed below the screen.
    const open = boundsAt(world, SETTINGS);
    assert.deepStrictEqual(open, rect(1337, 507, WIDTH, SETTINGS));
    assertInside(open, WORK, 'the whole settings panel');
    assert.strictEqual(bottomOf(open), bottomOf(small), 'the bottom edge did not move');
    assert.deepStrictEqual(boundsAt(world, SMALL), small, 'closing settings returns the window to exactly where it was');
    assert.deepStrictEqual(boundsAt(world, MINIMAL), rect(1337, 887, WIDTH, MINIMAL), 'minimal mode keeps the bottom margin');
    // Content taller than the screen is cut to the work area (the page scrolls).
    assert.deepStrictEqual(boundsAt(world, MAX_HEIGHT), rect(DOCK_X, WORK.y, WIDTH, WORK.height));
    assert.deepStrictEqual(boundsAt(world, SMALL), small);
}

function keepsItsTopEdgeElsewhere() {
    const world = opened();
    world.win.userDrags(100, 100);
    assert.deepStrictEqual(boundsAt(world, SETTINGS), rect(100, 100, WIDTH, SETTINGS));
    assert.deepStrictEqual(boundsAt(world, SMALL), rect(100, 100, WIDTH, SMALL));
    // Not docked (124 px above the taskbar) but too low for the settings panel.
    world.win.userDrags(100, 700);
    assert.deepStrictEqual(boundsAt(world, SETTINGS), rect(100, WORK.height - SETTINGS, WIDTH, SETTINGS),
        'raised until the panel just fits');
    assert.deepStrictEqual(boundsAt(world, SMALL), rect(100, 700, WIDTH, SMALL), 'and back to where the user put it');
    assert.deepStrictEqual(savedAfterDelay(world), [{ x: 100, y: 700, anchor: 'top' }],
        'only the place the user chose is saved, never the raised one');
}

// A tall panel reaches into the monitor below; the window stays on the one it is on.
function aTallPanelStaysOnItsOwnMonitor() {
    const below = { id: 4, bounds: rect(0, 1067, 1707, 1067), workArea: rect(0, 1067, 1707, 1019) };
    const world = created({ displays: [MAIN, below], saved: { x: 100, y: 850, anchor: 'top' } });
    world.statusWindow.show();
    assert.deepStrictEqual(boundsAt(world, MIN_HEIGHT), rect(100, 850, WIDTH, MIN_HEIGHT));
    assert.deepStrictEqual(boundsAt(world, SETTINGS), rect(100, WORK.height - SETTINGS, WIDTH, SETTINGS),
        'raised on its own monitor, not moved to the one below');
    assert.deepStrictEqual(boundsAt(world, MIN_HEIGHT), rect(100, 850, WIDTH, MIN_HEIGHT));
}

function clampsTheHeightToItsLimits() {
    assert.ok(MAX_HEIGHT < TALL_WORK.height, 'this display can show the tallest window');
    const world = opened({ displays: [TALL] });
    const cases = [
        [1, MIN_HEIGHT], [0, MIN_HEIGHT], [-500, MIN_HEIGHT], [MIN_HEIGHT - 1, MIN_HEIGHT], [MIN_HEIGHT, MIN_HEIGHT],
        [MIN_HEIGHT + 1, MIN_HEIGHT + 1], [MAX_HEIGHT - 1, MAX_HEIGHT - 1], [MAX_HEIGHT, MAX_HEIGHT],
        [MAX_HEIGHT + 1, MAX_HEIGHT], [1e9, MAX_HEIGHT],
        [195.4, 195], [195.5, 196], // the page measures in CSS pixels and may report a fraction
    ];
    for (const [reported, expected] of cases) {
        assert.strictEqual(boundsAt(world, reported).height, expected, `a reported height of ${reported}`);
        assertInside(world.win.getBounds(), TALL_WORK, `at ${reported}`);
    }
}

function ignoresHeightsThatAreNotNumbers() {
    const world = opened();
    const before = world.win.getBounds();
    const calls = world.win.boundsCalls;
    for (const value of NOT_NUMBERS) world.statusWindow.setContentHeight(value);
    assert.deepStrictEqual(world.win.getBounds(), before);
    assert.strictEqual(world.win.boundsCalls, calls, 'the window was not touched');
    // Such a value is not "the page has reported its size" either.
    const silent = created();
    silent.statusWindow.show();
    for (const value of NOT_NUMBERS) silent.statusWindow.setContentHeight(value);
    assert.strictEqual(silent.statusWindow.isVisible(), false);
}

function staysInsideTheWorkAreaWhereverItIsDragged() {
    const heights = [MIN_HEIGHT, MINIMAL, SMALL, SETTINGS, 1019, MAX_HEIGHT];
    let checked = 0;
    for (const displays of [[MAIN], [TOP_BAR], [MAIN, LEFT]]) {
        for (const { workArea: area } of displays) {
            // Corners, edges and the middle, plus spots hanging over every edge.
            const xs = [area.x - 100, area.x, area.x + 600, rightOf(area) - WIDTH, rightOf(area) - WIDTH + 100];
            const ys = [area.y - 30, area.y, area.y + 300, bottomOf(area) - SMALL - 60, bottomOf(area) - SMALL,
                bottomOf(area) - SMALL + 80];
            for (const x of xs) for (const y of ys) for (const height of heights) {
                const where = `dragged to ${x},${y}, then ${height} px`;
                const world = opened({ displays });
                world.win.userDrags(x, y);
                const dragged = world.win.getBounds();
                const home = world.screen.getDisplayMatching(dragged).workArea;
                const grown = boundsAt(world, height);
                assertInside(grown, home, where);
                assert.strictEqual(grown.height, Math.min(height, home.height), where);
                assert.strictEqual(grown.width, WIDTH, where);
                const back = boundsAt(world, SMALL);
                assertInside(back, home, `${where}, and back`);
                if (isInside(dragged, home)) assert.deepStrictEqual(back, dragged, `${where}: not back where the user put it`);
                assert.deepStrictEqual(boundsAt(world, height), grown, `${where}: a second time lands elsewhere`);
                checked++;
            }
        }
    }
    assert.strictEqual(checked, 4 * 5 * 6 * heights.length);
}

// --- Showing -------------------------------------------------------------------
function waitsForThePageBeforeShowing() {
    const world = created();
    world.statusWindow.show();
    assert.strictEqual(world.statusWindow.isVisible(), false, 'an empty window is never shown');
    assert.deepStrictEqual(world.win.shownAt, []);
    world.statusWindow.setContentHeight(SMALL);
    assert.strictEqual(world.statusWindow.isVisible(), true);
    assert.deepStrictEqual(world.visibility, [true]);
    assert.deepStrictEqual(world.win.shownAt, [rect(DOCK_X, DOCK_BOTTOM - SMALL, WIDTH, SMALL)],
        'it already had its size and place when it appeared');
}

function showsAnywayWhenThePageStaysSilent() {
    const world = created();
    world.statusWindow.show();
    const waiting = world.timers.pending(READY_TIMEOUT_MS);
    assert.strictEqual(waiting.length, 1, 'one fallback timer');
    world.timers.fire(waiting[0]);
    assert.strictEqual(world.statusWindow.isVisible(), true, 'something visible beats an app nobody can find');
    // The page wakes up after all: the window still takes its size.
    assert.strictEqual(boundsAt(world, SMALL).height, SMALL);
    assert.strictEqual(world.statusWindow.isVisible(), true);
}

// Without these two lines in the log, "the window is empty" and "the page
// never loaded" cannot be told apart afterwards.
function logsWhetherThePageCameUp() {
    const clock = { now: 1750000000000 };
    const world = created({ deps: { now: () => clock.now } });
    assert.deepStrictEqual(world.logged, [], 'nothing to say while the page loads');
    clock.now += 412;
    world.statusWindow.setContentHeight(SMALL);
    assert.deepStrictEqual(world.logged, [{ level: 'info', event: 'window_ready', fields: { ms: 412 } }]);
    world.statusWindow.setContentHeight(SETTINGS);
    world.statusWindow.setContentHeight(SMALL);
    assert.strictEqual(world.logged.length, 1, 'said once, not at every change of height');

    // The page that replaces a crashed one reports again, timed from the reload.
    clock.now += 60000;
    world.win.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    clock.now += 300;
    world.statusWindow.setContentHeight(SMALL);
    assert.deepStrictEqual(world.logged.map((entry) => entry.event), ['window_ready', 'renderer_gone', 'window_ready']);
    assert.deepStrictEqual(world.logged[2].fields, { ms: 300 });

    // A silent page: the window is shown anyway, and the log says it may be empty.
    const silent = created({ deps: { now: () => clock.now } });
    silent.statusWindow.show();
    silent.timers.fire(silent.timers.pending(READY_TIMEOUT_MS)[0]);
    assert.deepStrictEqual(silent.logged, [{ level: 'warn', event: 'window_not_ready', fields: { waitedMs: READY_TIMEOUT_MS } }]);
    clock.now += 5000;
    silent.statusWindow.setContentHeight(SMALL); // it wakes up late
    assert.deepStrictEqual(silent.logged[1], { level: 'info', event: 'window_ready', fields: { ms: 5000 } });

    // A window that went away while its page was loading has nothing to report.
    const gone = created();
    const waiting = gone.timers.pending(READY_TIMEOUT_MS)[0];
    gone.win.destroyed = true;
    gone.timers.fire(waiting);
    gone.statusWindow.setContentHeight(SMALL);
    assert.deepStrictEqual(gone.logged, []);
}

// Also the start at sign-in: the page loads, but nobody asked for the window.
function staysHiddenUnlessAShowIsStillWanted() {
    for (const [wanted, wake] of [[true, 'size report'], [true, 'timeout'], [false, 'size report'], [false, 'timeout']]) {
        const world = created();
        if (wanted) {
            world.statusWindow.show();
            world.statusWindow.hide(); // hide() cancels the remembered show
        }
        if (wake === 'size report') world.statusWindow.setContentHeight(SMALL);
        else world.timers.fireAll(READY_TIMEOUT_MS);
        assert.strictEqual(world.statusWindow.isVisible(), false, `shown by the ${wake} (show then hide: ${wanted})`);
        assert.deepStrictEqual(world.visibility, []);
        world.statusWindow.show();
        assert.strictEqual(world.statusWindow.isVisible(), true, 'the page is ready: a later show() works at once');
    }
}

// A window that comes up by itself (mining ran into trouble) must not take the
// keyboard. Whoever is typing somewhere else would type into it, and the Enter
// key presses a button.
function aWindowThatComesUpByItselfLeavesTheKeyboardAlone() {
    const world = opened();
    assert.strictEqual(world.win.focused, true, 'premise: a window the user asked for takes the keyboard');
    world.statusWindow.hide();
    world.statusWindow.show({ focus: false });
    assert.deepStrictEqual([world.statusWindow.isVisible(), world.win.focused], [true, false]);
    // Asked for by the user while it is up: now it takes the keyboard.
    world.statusWindow.show();
    assert.strictEqual(world.win.focused, true);

    // The same while the page is not ready: the wish is kept until it is.
    for (const wake of ['size report', 'timeout']) {
        const early = created();
        early.statusWindow.show({ focus: false });
        if (wake === 'size report') early.statusWindow.setContentHeight(SMALL);
        else early.timers.fireAll(READY_TIMEOUT_MS);
        assert.deepStrictEqual([early.statusWindow.isVisible(), early.win.focused], [true, false], wake);
    }
    // The user asks for the window while it waits to come up by itself: what
    // the user wants counts, whichever of the two came first.
    for (const order of [[{ focus: false }, undefined], [undefined, { focus: false }]]) {
        const both = created();
        order.forEach((options) => both.statusWindow.show(options));
        both.statusWindow.setContentHeight(SMALL);
        assert.strictEqual(both.win.focused, true, JSON.stringify(order));
    }
    // A window that has to be created first.
    const fresh = setup();
    fresh.statusWindow.show({ focus: false });
    fresh.statusWindow.setContentHeight(SMALL);
    assert.deepStrictEqual([fresh.statusWindow.isVisible(), fresh.win.focused], [true, false]);
}

function anOldFallbackTimerNeverShowsANewWindow() {
    const world = created();
    world.statusWindow.show();
    world.quitting = true;
    world.win.userCloses();
    world.quitting = false;
    assert.strictEqual(world.timers.pending(READY_TIMEOUT_MS).length, 0, 'the timer goes with its window');
    world.statusWindow.show(); // a new window, waiting for its own page
    assert.strictEqual(world.windows.length, 2);
    assert.strictEqual(world.timers.pending(READY_TIMEOUT_MS).length, 1);
    assert.strictEqual(world.statusWindow.isVisible(), false);
    world.statusWindow.setContentHeight(SMALL);
    assert.strictEqual(world.statusWindow.isVisible(), true);
    assert.strictEqual(world.timers.pending(READY_TIMEOUT_MS).length, 0, 'not needed once the page has reported');
}

function aWindowThatIsGoingAwayIsNotShown() {
    const world = created();
    world.statusWindow.show(); // remembered until the page is ready
    world.win.destroyed = true; // destroyed, and 'closed' has not been delivered yet
    assert.doesNotThrow(() => world.timers.fireAll(READY_TIMEOUT_MS));
    assert.deepStrictEqual(world.visibility, []);
}

// A window was destroyed, its 'closed' is still on the way, and a new window is
// built meanwhile. The late event belongs to the old window only.
function aLateClosedEventLeavesTheNewWindowAlone() {
    const world = created();
    const old = world.win;
    old.destroyed = true; // destroyed, and 'closed' has not been delivered yet
    world.statusWindow.show(); // builds the second window
    assert.strictEqual(world.windows.length, 2);
    world.statusWindow.setContentHeight(SMALL);
    assert.strictEqual(world.statusWindow.isVisible(), true);
    old.emit('closed');
    assert.strictEqual(world.statusWindow.isVisible(), true, 'the new window is still the status window');
    world.statusWindow.show();
    assert.strictEqual(world.windows.length, 2, 'and no third one is built');
    assert.strictEqual(world.timers.pending(READY_TIMEOUT_MS).length, 0);
}

function showAndToggleCreateTheWindowWhenNeeded() {
    for (const method of ['show', 'toggle']) {
        const world = setup();
        world.statusWindow[method]();
        assert.strictEqual(world.windows.length, 1, method);
        assert.strictEqual(world.statusWindow.isVisible(), false, `${method}: not before the page reported its size`);
        world.statusWindow.setContentHeight(SMALL);
        assert.strictEqual(world.statusWindow.isVisible(), true, method);
        world.statusWindow.show();
        assert.strictEqual(world.windows.length, 1, 'a live window is reused');
    }
}

function togglesBetweenShownAndHidden() {
    assert.strictEqual(setup().statusWindow.isVisible(), false, 'no window yet');
    const world = opened();
    for (const [method, visible] of [['toggle', false], ['toggle', true], ['hide', false], ['show', true]]) {
        world.statusWindow[method]();
        assert.strictEqual(world.statusWindow.isVisible(), visible, method);
    }
    assert.deepStrictEqual(world.visibility, [true, false, true, false, true]);
    // onVisibility is optional.
    const quiet = opened({ deps: { onVisibility: undefined } });
    assert.doesNotThrow(() => quiet.statusWindow.toggle());
    assert.strictEqual(quiet.statusWindow.isVisible(), false);
}

// --- Dragging and saving ---------------------------------------------------------
function doesNotMistakeItsOwnMovesForADrag() {
    // setBounds() and getBounds() can disagree by a pixel or two on scaled displays.
    for (const skew of [{ x: 0, y: 0 }, { x: 2, y: -2 }, { x: -2, y: 2 }, { x: 1, y: 0 }, { x: 0, y: -1 }]) {
        const label = JSON.stringify(skew);
        const world = opened();
        world.win.skew = skew;
        world.statusWindow.setContentHeight(SETTINGS);
        world.statusWindow.setContentHeight(SMALL);
        assert.ok(world.win.moves >= 2, 'growing upwards moved the window, and the window said so');
        assert.deepStrictEqual(world.timers.pending(SAVE_DELAY_MS), [], `a save was scheduled: ${label}`);
        world.statusWindow.flush();
        assert.deepStrictEqual(world.savedPositions, [], label);
        assert.deepStrictEqual(world.win.bounds, rect(DOCK_X, DOCK_BOTTOM - SMALL, WIDTH, SMALL),
            `the window crept away from its place: ${label}`);
    }
}

function aDragBecomesTheNewHome() {
    const world = opened();
    world.win.userDrags(100, 100);
    assert.deepStrictEqual(world.savedPositions, [], 'not written while the drag may still be going on');
    const waiting = world.timers.pending(SAVE_DELAY_MS);
    assert.strictEqual(waiting.length, 1);
    world.timers.fire(waiting[0]);
    assert.deepStrictEqual(world.savedPositions, [{ x: 100, y: 100, anchor: 'top' }]);
    // Three pixels along one axis is already a drag.
    for (const [dx, dy] of [[3, 0], [-3, 0], [0, 3], [0, -3], [400, 0], [0, -400]]) {
        const nudged = opened();
        nudged.win.userDrags(700, 450);
        nudged.win.userDrags(700 + dx, 450 + dy);
        assert.deepStrictEqual(savedAfterDelay(nudged), [{ x: 700 + dx, y: 450 + dy, anchor: 'top' }], `moved by ${dx},${dy}`);
        assert.deepStrictEqual(boundsAt(nudged, SETTINGS), rect(700 + dx, 450 + dy, WIDTH, SETTINGS));
    }
    // Dragged away and then back to where it was: that is where it stays.
    const back = opened();
    const start = back.win.getBounds();
    back.win.userDrags(100, 100);
    back.win.userDrags(start.x, start.y);
    assert.deepStrictEqual(boundsAt(back, MINIMAL), rect(DOCK_X, DOCK_BOTTOM - MINIMAL, WIDTH, MINIMAL));
    assert.deepStrictEqual(savedAfterDelay(back), [{ x: DOCK_X, y: DOCK_BOTTOM, anchor: 'bottom' }]);
}

function redocksWhenDraggedToTheBottom() {
    const world = opened();
    world.win.userDrags(100, 100);
    world.win.userDrags(600, WORK.height - SMALL - 10); // 10 px above the taskbar
    assert.deepStrictEqual(savedAfterDelay(world), [{ x: 600, y: WORK.height - 10, anchor: 'bottom' }],
        'a docked window is saved by its bottom edge');
    assert.deepStrictEqual(boundsAt(world, SETTINGS), rect(600, WORK.height - 10 - SETTINGS, WIDTH, SETTINGS), 'it grows upwards');
    assert.deepStrictEqual(boundsAt(world, SMALL), rect(600, WORK.height - 10 - SMALL, WIDTH, SMALL));
    // Dragged while the settings panel is open: judged at the size it has then.
    world.statusWindow.setContentHeight(SETTINGS);
    world.win.userDrags(200, 200);
    assert.deepStrictEqual(savedAfterDelay(world)[1], { x: 200, y: 200, anchor: 'top' });
    world.win.userDrags(200, WORK.height - SETTINGS);
    assert.deepStrictEqual(savedAfterDelay(world)[2], { x: 200, y: WORK.height, anchor: 'bottom' });
    assert.deepStrictEqual(boundsAt(world, SMALL), rect(200, WORK.height - SMALL, WIDTH, SMALL));
}

function savesOnceAfterTheDragSettles() {
    const world = opened();
    for (let step = 1; step <= 25; step++) world.win.userDrags(DOCK_X - step * 10, 804 - step * 5);
    assert.strictEqual(world.timers.pending(SAVE_DELAY_MS).length, 1, 'every move restarts the delay');
    assert.deepStrictEqual(world.savedPositions, []);
    assert.deepStrictEqual(savedAfterDelay(world), [{ x: DOCK_X - 250, y: 679, anchor: 'top' }]);
    world.statusWindow.flush();
    assert.strictEqual(world.savedPositions.length, 1, 'already written by the timer: nothing left to flush');
}

function flushSavesAPendingPositionAtOnce() {
    const idle = opened();
    idle.statusWindow.flush();
    assert.deepStrictEqual(idle.savedPositions, [], 'nothing was waiting');
    const world = opened();
    world.win.userDrags(100, 100);
    world.statusWindow.flush();
    assert.deepStrictEqual(world.savedPositions, [{ x: 100, y: 100, anchor: 'top' }]);
    assert.deepStrictEqual(world.timers.pending(SAVE_DELAY_MS), [], 'the delayed save was cancelled');
    world.statusWindow.flush();
    assert.strictEqual(world.savedPositions.length, 1, 'a second flush has nothing to write');
}

// --- Closing -------------------------------------------------------------------
function closingHidesInsteadOfQuitting() {
    const world = opened();
    assert.strictEqual(world.win.userCloses().defaultPrevented, true);
    assert.strictEqual(world.win.isDestroyed(), false);
    assert.strictEqual(world.statusWindow.isVisible(), false);
    assert.deepStrictEqual(world.visibility, [true, false]);
    world.statusWindow.show();
    assert.strictEqual(world.statusWindow.isVisible(), true, 'it comes back from the tray');
}

function aRealQuitClosesTheWindow() {
    const world = opened();
    const old = world.win;
    world.quitting = true;
    assert.strictEqual(world.win.userCloses().defaultPrevented, false);
    assert.strictEqual(world.win.isDestroyed(), true);
    assert.deepStrictEqual(world.visibility, [true], 'not hidden first');
    // Nothing touches the destroyed window afterwards.
    assert.strictEqual(world.statusWindow.isVisible(), false);
    assert.doesNotThrow(() => world.statusWindow.hide());
    assert.doesNotThrow(() => world.statusWindow.setContentHeight(SETTINGS));
    assert.doesNotThrow(() => world.statusWindow.flush());
    for (const name of DISPLAY_EVENTS) assert.doesNotThrow(() => world.screen.emit(name, {}, MAIN, ['workArea']), name);
    assert.doesNotThrow(() => world.timers.fireAll(READY_TIMEOUT_MS));
    assert.doesNotThrow(() => old.emit('move'), 'a late event of the window that is gone');
    // If it is wanted again, a new one is built and waits for its own page.
    world.statusWindow.show();
    assert.strictEqual(world.windows.length, 2);
    assert.strictEqual(world.windows[1].options.height, SMALL, 'it starts at the last height the page had');
    for (const name of DISPLAY_EVENTS) {
        assert.strictEqual(world.screen.listenerCount(name), 1, `${name}: one listener, however many windows there were`);
    }
    assert.strictEqual(world.statusWindow.isVisible(), false, 'the new page has not reported its size yet');
    world.statusWindow.setContentHeight(SMALL);
    assert.strictEqual(world.windows[1].visible, true);
}

// --- Trusting IPC senders ----------------------------------------------------------
const framed = (world, url) => ({ sender: world.win.webContents, senderFrame: { url } });

// The address as text, with nothing percent-encoded.
function unescapedFileUrl(file) {
    const slashed = file.split(path.sep).join('/');
    return slashed.startsWith('/') ? `file://${slashed}` : `file:///${slashed}`;
}

function trustsItsOwnPage() {
    const world = opened();
    const trusted = (url) => world.statusWindow.isTrustedSender(framed(world, url));
    assert.strictEqual(trusted(PAGE_URL), true);
    assert.strictEqual(trusted(`${PAGE_URL}#settings`), true, 'a hash is still the same page');
    // Chromium and Node do not percent-encode alike.
    const plain = unescapedFileUrl(PAGE);
    assert.notStrictEqual(plain, PAGE_URL, 'the two spellings really differ');
    assert.strictEqual(trusted(plain), true, 'nothing escaped');
    assert.strictEqual(trusted(PAGE_URL.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase())), true, 'lower-case escapes');
    assert.strictEqual(trusted(PAGE_URL.replace(/index\.html$/, '%69ndex%2Ehtml')), true, 'more escaped than needed');
    if (process.platform === 'win32') {
        // Windows file names ignore case, and so does the drive letter.
        assert.strictEqual(trusted(fileUrl(PAGE.toUpperCase())), true);
        assert.strictEqual(trusted(fileUrl(PAGE.toLowerCase())), true);
    } else if (process.platform === 'linux') {
        assert.strictEqual(trusted(fileUrl(PAGE.toUpperCase())), false, 'another file where case matters');
    }
}

function distrustsEveryOtherPage() {
    const world = opened();
    const remote = new URL(PAGE_URL);
    remote.host = 'example.invalid';
    const others = [
        fileUrl(APP_DIR, 'other.html'), fileUrl(APP_DIR, 'index.html.bak'), fileUrl(APP_DIR, 'index.htm'),
        fileUrl(APP_DIR, 'sub', 'index.html'), fileUrl(path.dirname(APP_DIR), 'index.html'), fileUrl(APP_DIR),
        remote.href, // the same path on another machine
        'http://localhost/index.html',
        `https://example.com/${PAGE_URL.replace(/^file:\/+/, '')}`,
        'about:blank', 'about:srcdoc', 'data:text/html,<p>hello</p>', 'blob:null/7d0d3c5e', 'chrome://gpu/',
        'devtools://devtools/bundled/inspector.html', 'javascript:void 0', 'index.html',
        PAGE, // a path is not a URL
        '', undefined, null, 42, {}, [],
    ];
    for (const url of others) {
        assert.strictEqual(world.statusWindow.isTrustedSender(framed(world, url)), false, `a frame at ${String(url)}`);
    }
}

function distrustsOtherSendersAndLostFrames() {
    const world = opened();
    const { webContents } = world.win;
    const stranger = new FakeWebContents();
    stranger.url = PAGE_URL;
    assert.strictEqual(world.statusWindow.isTrustedSender({ sender: stranger, senderFrame: { url: PAGE_URL } }), false,
        'another window showing the same page');
    assert.strictEqual(world.statusWindow.isTrustedSender({ senderFrame: { url: PAGE_URL } }), false, 'no sender');
    for (const event of [undefined, null, {}, 0, 'event']) {
        assert.strictEqual(world.statusWindow.isTrustedSender(event), false, String(event));
    }
    // Electron throws when a frame that is gone is touched. The window's own
    // address would pass, but it is not what sent the message.
    webContents.url = PAGE_URL;
    const disposedFrame = {
        sender: webContents,
        get senderFrame() { throw new Error('Render frame was disposed before WebFrameMain could be accessed'); },
    };
    assert.strictEqual(world.statusWindow.isTrustedSender(disposedFrame), false);
    const disposedUrl = { sender: webContents, senderFrame: { get url() { throw new Error('disposed'); } } };
    assert.strictEqual(world.statusWindow.isTrustedSender(disposedUrl), false);
}

// Electron gives no frame when it navigated or was destroyed after sending.
// What the window shows now does not say who sent the message.
function distrustsAMessageWithoutItsFrame() {
    const world = opened();
    const { webContents } = world.win;
    webContents.url = PAGE_URL;
    for (const event of [{ sender: webContents, senderFrame: null }, { sender: webContents }, { sender: webContents, senderFrame: undefined }]) {
        assert.strictEqual(world.statusWindow.isTrustedSender(event), false);
    }
    webContents.getURL = () => { throw new Error('the window must not be asked'); };
    assert.strictEqual(world.statusWindow.isTrustedSender({ sender: webContents, senderFrame: null }), false);
    assert.strictEqual(world.statusWindow.isTrustedSender(framed(world, PAGE_URL)), true);
}

function distrustsEverythingOnceTheWindowIsGone() {
    assert.strictEqual(setup().statusWindow.isTrustedSender({ sender: undefined, senderFrame: { url: PAGE_URL } }), false,
        'before create()');
    const world = opened();
    const event = framed(world, PAGE_URL);
    assert.strictEqual(world.statusWindow.isTrustedSender(event), true);
    world.win.destroyed = true; // destroyed, and 'closed' has not been delivered yet
    assert.strictEqual(world.statusWindow.isTrustedSender(event), false);
    world.win.destroy();
    assert.strictEqual(world.statusWindow.isTrustedSender(event), false);
    // A new window does not make the old one's messages good again.
    world.statusWindow.show();
    assert.strictEqual(world.statusWindow.isTrustedSender(event), false);
    assert.strictEqual(world.statusWindow.isTrustedSender(framed(world, PAGE_URL)), true);
}

// --- Messages to the page ------------------------------------------------------------
function sendsOnlyToALiveWindow() {
    const world = setup();
    assert.doesNotThrow(() => world.statusWindow.send('view', { status: 'IDLE' }), 'before the window exists');
    world.statusWindow.create();
    const payload = { status: 'MINING' };
    world.statusWindow.send('view', payload);
    assert.deepStrictEqual(world.win.webContents.sent, [['view', payload]]);
    assert.strictEqual(world.win.webContents.sent[0][1], payload);
    world.win.webContents.destroyed = true; // the page is gone, the window is not
    assert.doesNotThrow(() => world.statusWindow.send('view', payload));
    world.win.webContents.destroyed = false;
    world.win.destroyed = true;
    assert.doesNotThrow(() => world.statusWindow.send('view', payload));
    assert.strictEqual(world.win.webContents.sent.length, 1);
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    createsOneLockedDownWindow, reportsAPageThatCannotBeLoaded,
    startsInTheBottomRightCorner, restoresASavedPosition, restoresOnlyWhenHalfTheWindowIsOnADisplay,
    comesBackWhereTheUserLeftIt, comesBackWhereAShortWindowWasLeftNearTheBottom,
    growsUpwardsWhenDockedAtTheBottom, keepsItsTopEdgeElsewhere, aTallPanelStaysOnItsOwnMonitor, clampsTheHeightToItsLimits,
    ignoresHeightsThatAreNotNumbers, staysInsideTheWorkAreaWhereverItIsDragged,
    waitsForThePageBeforeShowing, showsAnywayWhenThePageStaysSilent, logsWhetherThePageCameUp,
    staysHiddenUnlessAShowIsStillWanted, aWindowThatComesUpByItselfLeavesTheKeyboardAlone,
    anOldFallbackTimerNeverShowsANewWindow, aWindowThatIsGoingAwayIsNotShown, aLateClosedEventLeavesTheNewWindowAlone,
    showAndToggleCreateTheWindowWhenNeeded, togglesBetweenShownAndHidden,
    doesNotMistakeItsOwnMovesForADrag, aDragBecomesTheNewHome, redocksWhenDraggedToTheBottom,
    savesOnceAfterTheDragSettles, flushSavesAPendingPositionAtOnce,
    closingHidesInsteadOfQuitting, aRealQuitClosesTheWindow,
    trustsItsOwnPage, distrustsEveryOtherPage, distrustsOtherSendersAndLostFrames, distrustsAMessageWithoutItsFrame,
    distrustsEverythingOnceTheWindowIsGone,
    sendsOnlyToALiveWindow,
];

module.exports = async function run() {
    await runCases(CASES, 'status-window');
    process.stdout.write(`  status-window: ${CASES.length} cases passed (locked-down window, placement and restore, `
        + 'anchored resizing, show/hide rules, drag saving, IPC sender checks)\n');
};
