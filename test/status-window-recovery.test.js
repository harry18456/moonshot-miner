// Behavioural tests for lib/status-window.js, part two: what the window does
// when its surroundings change. A monitor is unplugged, the resolution changes,
// the operating system moves the window by itself, the page crashes.
// The fakes are those of ./status-window-harness.
const assert = require('assert');
const {
    WIDTH, SAVE_DELAY_MS, MAX_RELOADS, RELOAD_WINDOW_MS, DISPLAY_SETTLE_MS,
} = require('../lib/status-window');
const {
    rect, WORK, MAIN, LEFT, DISPLAY_EVENTS, SMALL, SETTINGS, DOCK_X, DOCK_BOTTOM,
    assertInside, opened, boundsAt, savedAfterDelay, runCases,
} = require('./status-window-harness');

const T0 = 1750000000000;
// The place the user chose in these cases: on the monitor to the left.
const ON_THE_LEFT = Object.freeze({ x: -500, y: 300, anchor: 'top' });

// A window on screen whose clock the case moves.
function openedAt(options = {}) {
    const clock = { now: T0 };
    const world = opened({ ...options, deps: { now: () => clock.now, ...options.deps } });
    return { world, clock };
}

// --- Display changes -------------------------------------------------------------
function comesBackWhenItsMonitorIsUnplugged() {
    for (const name of DISPLAY_EVENTS) {
        const world = opened({ displays: [MAIN, LEFT], saved: { x: -500, y: 300, anchor: 'top' } });
        // As long as its monitor is there, a display event changes nothing.
        world.screen.emit(name, {}, MAIN, ['scaleFactor']);
        assert.deepStrictEqual(world.win.getBounds(), rect(-500, 300, WIDTH, SMALL), name);
        world.screen.displays = [MAIN];
        world.screen.emit(name, {}, LEFT);
        assert.deepStrictEqual(world.win.getBounds(), rect(0, 300, WIDTH, SMALL), `after ${name}: the nearest place, same height`);
        assertInside(boundsAt(world, SETTINGS), WORK, `after ${name}, with the settings open`);
        assert.deepStrictEqual(world.timers.pending(SAVE_DELAY_MS), [], 'being rescued is not a drag');
        world.statusWindow.flush();
        assert.deepStrictEqual(world.savedPositions, [], 'and what is on disk is still the place the user chose');
        // The monitor is plugged in again: the window is back where it was.
        world.screen.displays = [MAIN, LEFT];
        world.screen.emit(name, {}, LEFT);
        assert.deepStrictEqual(boundsAt(world, SMALL), rect(-500, 300, WIDTH, SMALL), `${name}: back in its place`);
    }
}

function staysInsideAfterTheResolutionShrinks() {
    const world = opened();
    const smaller = rect(0, 0, 1280, 680);
    world.screen.displays = [{ id: 1, bounds: rect(0, 0, 1280, 720), workArea: smaller }];
    world.screen.emit('display-metrics-changed', {}, world.screen.displays[0], ['bounds', 'workArea']);
    assertInside(world.win.getBounds(), smaller, 'after the change');
    assertInside(boundsAt(world, SETTINGS), smaller, 'with the settings open');
    assertInside(boundsAt(world, SMALL), smaller, 'and closed again');
    // A game changed the resolution and gave it back: the window is docked in its corner again.
    world.screen.displays = [MAIN];
    world.screen.emit('display-metrics-changed', {}, MAIN, ['bounds', 'workArea']);
    assert.deepStrictEqual(world.win.getBounds(), rect(DOCK_X, DOCK_BOTTOM - SMALL, WIDTH, SMALL));
    assert.deepStrictEqual(savedAfterDelay(world), [], 'none of this was a drag');
}

// The display can also change while the window is hidden and nobody tells it.
function showPutsAHiddenWindowBackOnScreen() {
    const world = opened({ displays: [MAIN, LEFT], saved: { x: -500, y: 300, anchor: 'top' } });
    world.statusWindow.hide();
    world.screen.displays = [MAIN];
    world.statusWindow.show();
    assert.strictEqual(world.statusWindow.isVisible(), true);
    assertInside(world.win.shownAt[world.win.shownAt.length - 1], WORK, 'when it appeared');
}

// Windows moves the windows of a monitor that goes away, and it does so before
// or after it tells the app. Either way that move is not a drag: the place the
// user chose must still be there when the monitor comes back.
function aMoveByTheSystemAroundADisplayChangeIsNotADrag() {
    for (const order of ['the move first', 'the event first']) {
        for (const name of DISPLAY_EVENTS) {
            const label = `${order}, ${name}`;
            const { world, clock } = openedAt({ displays: [MAIN, LEFT], saved: ON_THE_LEFT });
            world.screen.displays = [MAIN];
            const steps = [() => world.win.systemMoves(40, 300), () => world.screen.emit(name, {}, LEFT)];
            if (order === 'the event first') steps.reverse();
            steps[0]();
            clock.now += 80;
            steps[1]();
            assert.deepStrictEqual(world.win.getBounds(), rect(0, 300, WIDTH, SMALL), `${label}: the nearest place to its own`);
            for (const position of savedAfterDelay(world)) assert.deepStrictEqual(position, ON_THE_LEFT, label);
            // The monitor is plugged in again, hours later.
            clock.now += 3 * 3600 * 1000;
            world.screen.displays = [MAIN, LEFT];
            world.screen.emit('display-added', {}, LEFT);
            assert.deepStrictEqual(world.win.getBounds(), rect(-500, 300, WIDTH, SMALL), `${label}: back in its place`);
            world.statusWindow.flush();
            for (const position of world.savedPositions) assert.deepStrictEqual(position, ON_THE_LEFT, label);
        }
    }
}

// The system needs more than one step for it (the move, then the size for the
// other monitor's scaling), and a second display event can follow the first.
function aMoveInSeveralStepsIsUndoneAsOne() {
    const { world, clock } = openedAt({ displays: [MAIN, LEFT], saved: ON_THE_LEFT });
    world.screen.displays = [MAIN];
    world.win.systemMoves(40, 300);
    clock.now += 600; // the first step is on disk by now
    assert.deepStrictEqual(savedAfterDelay(world), [{ x: 40, y: 300, anchor: 'top' }], 'premise: it looked like a drag');
    world.win.systemMoves(60, 320);
    clock.now += 700;
    world.screen.emit('display-removed', {}, LEFT);
    assert.deepStrictEqual(world.win.getBounds(), rect(0, 300, WIDTH, SMALL));
    assert.deepStrictEqual(savedAfterDelay(world).at(-1), ON_THE_LEFT, 'what was written in between is put right');
    clock.now += 900;
    world.screen.emit('display-metrics-changed', {}, MAIN, ['workArea']);
    world.win.systemMoves(80, 340);
    assert.deepStrictEqual(world.win.getBounds(), rect(0, 300, WIDTH, SMALL), 'each display event starts the wait again');
    assert.deepStrictEqual(savedAfterDelay(world).at(-1), ON_THE_LEFT);
}

// The two rules hold for a moment only. A move that has nothing to do with a
// display change is the user's, as before.
function aMoveLongBeforeOrAfterADisplayChangeIsADrag() {
    const before = openedAt();
    before.world.win.userDrags(100, 100);
    before.clock.now += DISPLAY_SETTLE_MS;
    before.world.screen.emit('display-metrics-changed', {}, MAIN, ['workArea']);
    assert.deepStrictEqual(before.world.win.getBounds(), rect(100, 100, WIDTH, SMALL), 'the drag stands');
    assert.deepStrictEqual(savedAfterDelay(before.world), [{ x: 100, y: 100, anchor: 'top' }]);

    const after = openedAt();
    after.world.screen.emit('display-metrics-changed', {}, MAIN, ['workArea']);
    after.clock.now += DISPLAY_SETTLE_MS - 1;
    after.world.win.systemMoves(100, 100);
    assert.deepStrictEqual(after.world.win.getBounds(), rect(DOCK_X, DOCK_BOTTOM - SMALL, WIDTH, SMALL), 'still settling: put back');
    assert.deepStrictEqual(after.world.timers.pending(SAVE_DELAY_MS), []);
    after.clock.now += 1;
    after.world.win.userDrags(100, 100);
    assert.deepStrictEqual(savedAfterDelay(after.world), [{ x: 100, y: 100, anchor: 'top' }], 'settled: a drag again');

    // A real drag is a long run of moves. Only its end can be near a display
    // change, and then all of it is taken back, not its last pixel.
    const dragged = openedAt();
    for (let step = 1; step <= 40; step++) {
        dragged.world.win.userDrags(DOCK_X - step * 10, 500);
        dragged.clock.now += 50;
    }
    dragged.world.screen.emit('display-metrics-changed', {}, MAIN, ['workArea']);
    assert.deepStrictEqual(dragged.world.win.getBounds(), rect(DOCK_X, DOCK_BOTTOM - SMALL, WIDTH, SMALL));
}

// A window in the tray is not on screen: whatever moves it is not the user.
// This is the usual case, because the window is hidden most of the time.
function aHiddenWindowIsNeverDragged() {
    const world = opened({ saved: { x: 100, y: 100, anchor: 'top' } });
    world.statusWindow.hide();
    world.win.systemMoves(900, 500);
    assert.deepStrictEqual(savedAfterDelay(world), [], 'nothing is written');
    world.statusWindow.show();
    assert.deepStrictEqual(world.win.getBounds(), rect(100, 100, WIDTH, SMALL), 'it comes up where the user left it');
    // On screen again, it can be dragged as always.
    world.win.userDrags(300, 200);
    assert.deepStrictEqual(savedAfterDelay(world), [{ x: 300, y: 200, anchor: 'top' }]);
}

// --- A page that crashes ---------------------------------------------------------
function reloadsACrashedPageAtMostThreeTimes() {
    const world = opened();
    const gone = (target, reason) => target.win.webContents.emit('render-process-gone', {}, { reason, exitCode: 1 });
    for (let crash = 1; crash <= 3; crash++) {
        gone(world, 'crashed');
        assert.strictEqual(world.win.reloads, crash);
    }
    for (const reason of ['crashed', 'oom', 'killed']) gone(world, reason);
    assert.strictEqual(world.win.reloads, 3, 'a page that keeps crashing is left alone');
    assert.strictEqual(world.logged.filter((entry) => entry.level === 'error').length, 6, 'every crash is logged');
    assert.strictEqual(MAX_RELOADS, 3);

    // The limit is per minute, not for the lifetime of the app: a crash a week
    // must not use up the three reloads for good.
    const clock = { now: 1750000000000 };
    const slow = opened({ deps: { now: () => clock.now } });
    for (let crash = 1; crash <= 10; crash++) {
        gone(slow, 'crashed');
        assert.strictEqual(slow.win.reloads, crash);
        clock.now += RELOAD_WINDOW_MS / MAX_RELOADS;
    }
    const burst = opened({ deps: { now: () => clock.now } });
    for (let crash = 1; crash <= MAX_RELOADS + 2; crash++) gone(burst, 'crashed');
    assert.strictEqual(burst.win.reloads, MAX_RELOADS);
    clock.now += RELOAD_WINDOW_MS - 1;
    gone(burst, 'crashed');
    assert.strictEqual(burst.win.reloads, MAX_RELOADS, 'still inside the minute');
    clock.now += 1;
    gone(burst, 'crashed');
    assert.strictEqual(burst.win.reloads, MAX_RELOADS + 1, 'a minute after the burst it is tried again');

    const clean = opened();
    gone(clean, 'clean-exit');
    assert.strictEqual(clean.win.reloads, 0, 'the page left on purpose');
    const quitting = opened();
    quitting.quitting = true;
    gone(quitting, 'crashed');
    assert.strictEqual(quitting.win.reloads, 0, 'the app is closing');
    // The report can arrive without details, or for a window that is already destroyed.
    const late = opened();
    assert.doesNotThrow(() => late.win.webContents.emit('render-process-gone', {}, undefined));
    late.win.destroyed = true;
    assert.doesNotThrow(() => gone(late, 'crashed'));
}

// After three crashes in a minute the page is left alone, and the window is
// empty. Asking for the window is a new reason to try.
function showReloadsAPageThatStayedCrashed() {
    const { world, clock } = openedAt();
    for (let crash = 1; crash <= MAX_RELOADS + 1; crash++) world.win.pageCrashes();
    assert.strictEqual(world.win.reloads, MAX_RELOADS, 'premise: the page is no longer reloaded');
    world.statusWindow.hide();
    clock.now += 5000;
    world.statusWindow.show();
    assert.strictEqual(world.win.reloads, MAX_RELOADS + 1);
    assert.strictEqual(world.statusWindow.isVisible(), true);
    // The new page reports its size like the first one did, and the log says how long it took.
    clock.now += 180;
    world.statusWindow.setContentHeight(SMALL);
    const ready = world.logged.filter((entry) => entry.event === 'window_ready').at(-1);
    assert.deepStrictEqual(ready.fields, { ms: 180 });

    // The tray icon does the same: the first click hides the empty window, the second brings a new page.
    for (let crash = 1; crash <= MAX_RELOADS + 1; crash++) world.win.pageCrashes();
    const reloads = world.win.reloads;
    world.statusWindow.toggle();
    assert.strictEqual(world.win.reloads, reloads, 'hiding reloads nothing');
    world.statusWindow.toggle();
    assert.strictEqual(world.win.reloads, reloads + 1);

    // A page that works is left alone.
    const healthy = opened();
    healthy.statusWindow.hide();
    healthy.statusWindow.show();
    healthy.statusWindow.show();
    assert.strictEqual(healthy.win.reloads, 0);
    // The page object can be gone while the window still exists.
    const torn = opened();
    torn.statusWindow.hide();
    torn.win.webContents.destroyed = true;
    assert.doesNotThrow(() => torn.statusWindow.show());
    assert.strictEqual(torn.win.reloads, 0);
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    comesBackWhenItsMonitorIsUnplugged, staysInsideAfterTheResolutionShrinks, showPutsAHiddenWindowBackOnScreen,
    aMoveByTheSystemAroundADisplayChangeIsNotADrag, aMoveInSeveralStepsIsUndoneAsOne,
    aMoveLongBeforeOrAfterADisplayChangeIsADrag, aHiddenWindowIsNeverDragged,
    reloadsACrashedPageAtMostThreeTimes, showReloadsAPageThatStayedCrashed,
];

module.exports = async function run() {
    await runCases(CASES, 'status-window-recovery');
    process.stdout.write(`  status-window-recovery: ${CASES.length} cases passed (display changes, moves by the system, `
        + 'a page that crashes)\n');
};
