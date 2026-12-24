const assert = require('assert');
const {
    DEFAULT_MARGIN,
    DOCK_DISTANCE,
    clampToWorkArea,
    rectAt,
    placeAt,
    spotOf,
    pickAnchor,
    defaultSpot,
    visibleFraction,
    findWorkArea,
    keptStrip,
    parseSavedPosition,
    initialSpot,
    positionToSave,
    clampContentHeight,
} = require('../lib/window-geometry');

// The display the off-screen settings panel was found on: 2560x1600 at 150 %.
const WORK = { x: 0, y: 0, width: 1707, height: 1019 };
const SECOND = { x: -1920, y: 0, width: 1920, height: 1040 };
const SMALL = { width: 350, height: 195 };
const SETTINGS = { width: 350, height: 492 };
const MINIMAL = { width: 350, height: 112 };
// Window width and the smallest height the window ever has.
const STRIP = { width: 350, height: 80 };

function testDefaultSpotIsDockedInTheCorner() {
    const spot = defaultSpot(WORK, 350);
    assert.deepStrictEqual(spot, { x: 1337, y: 999, anchor: 'bottom' });
    assert.strictEqual(DEFAULT_MARGIN, 20);
    assert.deepStrictEqual(placeAt(spot, SMALL, WORK), { x: 1337, y: 804, width: 350, height: 195 });
    assert.strictEqual(pickAnchor(placeAt(spot, SMALL, WORK), WORK), 'bottom', 'the default position counts as docked');

    // A taskbar on the top or left edge moves the work area's origin.
    assert.deepStrictEqual(defaultSpot({ x: 0, y: 48, width: 1707, height: 1019 }, 350), { x: 1337, y: 1047, anchor: 'bottom' });
    assert.deepStrictEqual(defaultSpot({ x: 60, y: 0, width: 1647, height: 1067 }, 350), { x: 1337, y: 1047, anchor: 'bottom' });
    assert.deepStrictEqual(defaultSpot(SECOND, 350), { x: -370, y: 1020, anchor: 'bottom' });
    // A display smaller than the window still gets a spot inside it.
    const tiny = { x: 10, y: 10, width: 300, height: 15 };
    assert.deepStrictEqual(defaultSpot(tiny, 350), { x: 10, y: 10, anchor: 'bottom' });
    assert.deepStrictEqual(defaultSpot(WORK, 350, 0), { x: 1357, y: 1019, anchor: 'bottom' });
}

function testContentChangesKeepTheSpot() {
    const docked = defaultSpot(WORK, 350);
    // The reported defect: opening settings must not push the Save button off screen.
    const open = placeAt(docked, SETTINGS, WORK);
    assert.deepStrictEqual(open, { x: 1337, y: 507, width: 350, height: 492 });
    assert.ok(open.y + open.height <= WORK.y + WORK.height, 'the whole panel is inside the work area');
    assert.strictEqual(open.y + open.height, 999, 'the bottom edge did not move');
    assert.deepStrictEqual(placeAt(docked, SMALL, WORK), { x: 1337, y: 804, width: 350, height: 195 },
        'closing settings returns the window to exactly where it was');
    assert.deepStrictEqual(placeAt(docked, MINIMAL, WORK), { x: 1337, y: 887, width: 350, height: 112 },
        'minimal mode keeps the same bottom margin');

    // A window the user moved up keeps its top edge.
    const high = { x: 100, y: 100, anchor: 'top' };
    assert.deepStrictEqual(placeAt(high, SETTINGS, WORK), { x: 100, y: 100, width: 350, height: 492 });
    assert.deepStrictEqual(placeAt(high, SMALL, WORK), { x: 100, y: 100, width: 350, height: 195 });

    // Top-anchored but too low for the panel: moved up only as far as needed,
    // and back again, because the spot itself never changes.
    const low = { x: 100, y: 700, anchor: 'top' };
    assert.deepStrictEqual(placeAt(low, SETTINGS, WORK), { x: 100, y: 527, width: 350, height: 492 });
    assert.deepStrictEqual(placeAt(low, SMALL, WORK), { x: 100, y: 700, width: 350, height: 195 });
    assert.deepStrictEqual(placeAt(low, MINIMAL, WORK), { x: 100, y: 700, width: 350, height: 112 });

    // Content taller than the screen is cut to the work area (the page scrolls).
    assert.deepStrictEqual(placeAt(docked, { width: 350, height: 3000 }, WORK), { x: 1337, y: 0, width: 350, height: 1019 });
    assert.deepStrictEqual(placeAt(high, { width: 350, height: 3000 }, WORK), { x: 100, y: 0, width: 350, height: 1019 });
    // A spot dropped partly off screen gives bounds that are fully on it.
    assert.deepStrictEqual(placeAt({ x: 1500, y: -40, anchor: 'top' }, SMALL, WORK), { x: 1357, y: 0, width: 350, height: 195 });
    assert.deepStrictEqual(placeAt({ x: -80, y: 1100, anchor: 'bottom' }, SMALL, WORK), { x: 0, y: 824, width: 350, height: 195 });

    assert.deepStrictEqual(rectAt(docked, SETTINGS), { x: 1337, y: 507, width: 350, height: 492 });
    assert.deepStrictEqual(rectAt({ x: 5, y: 2000, anchor: 'top' }, SMALL), { x: 5, y: 2000, width: 350, height: 195 },
        'rectAt does not clamp');
}

function testSpotsRoundTripThroughBounds() {
    for (const anchor of ['top', 'bottom']) {
        for (const size of [SMALL, SETTINGS, MINIMAL, STRIP]) {
            for (const spot of [{ x: 100, y: 500, anchor }, { x: -1500, y: 300, anchor }, { x: 0, y: 1019, anchor }]) {
                assert.deepStrictEqual(spotOf(rectAt(spot, size), anchor), spot, `${anchor} ${size.height}`);
            }
        }
    }
    assert.deepStrictEqual(spotOf({ x: 10, y: 20, width: 350, height: 100 }, 'bottom'), { x: 10, y: 120, anchor: 'bottom' });
    assert.deepStrictEqual(spotOf({ x: 10, y: 20, width: 350, height: 100 }, 'top'), { x: 10, y: 20, anchor: 'top' });
    assert.deepStrictEqual(spotOf({ x: 10, y: 20, width: 350, height: 100 }, 'sideways'), { x: 10, y: 20, anchor: 'top' });
    assert.deepStrictEqual(keptStrip({ x: 10, y: 500, anchor: 'top' }, STRIP), { x: 10, y: 500, width: 350, height: 80 });
    assert.deepStrictEqual(keptStrip({ x: 10, y: 500, anchor: 'bottom' }, STRIP), { x: 10, y: 420, width: 350, height: 80 });
}

function testDocking() {
    assert.strictEqual(DOCK_DISTANCE, 48);
    assert.strictEqual(pickAnchor({ x: 0, y: 1019 - 195 - 48, width: 350, height: 195 }, WORK), 'bottom');
    assert.strictEqual(pickAnchor({ x: 0, y: 1019 - 195 - 49, width: 350, height: 195 }, WORK), 'top');
    assert.strictEqual(pickAnchor({ x: 0, y: 900, width: 350, height: 195 }, WORK), 'bottom', 'hanging below the screen');
    assert.strictEqual(pickAnchor({ x: 100, y: 100, width: 350, height: 195 }, WORK), 'top');
    const topBar = { x: 0, y: 48, width: 1707, height: 1019 };
    assert.strictEqual(pickAnchor({ x: 0, y: 48 + 1019 - 195 - 48, width: 350, height: 195 }, topBar), 'bottom');
    assert.strictEqual(pickAnchor({ x: 0, y: 48 + 1019 - 195 - 49, width: 350, height: 195 }, topBar), 'top');
}

function testClampAndVisibility() {
    assert.deepStrictEqual(clampToWorkArea({ x: -50, y: -50, width: 5000, height: 100 }, WORK),
        { x: 0, y: 0, width: 1707, height: 100 });
    assert.deepStrictEqual(clampToWorkArea({ x: 1600, y: 1000, width: 350, height: 195 }, WORK),
        { x: 1357, y: 824, width: 350, height: 195 });
    assert.deepStrictEqual(clampToWorkArea({ x: 0, y: 0, width: 350, height: 195 }, { x: 0, y: 48, width: 1707, height: 1019 }),
        { x: 0, y: 48, width: 350, height: 195 });
    // The far edges of a work area that does not start at 0,0.
    assert.deepStrictEqual(clampToWorkArea({ x: 5000, y: 5000, width: 350, height: 195 }, { x: 0, y: 48, width: 1707, height: 1019 }),
        { x: 1357, y: 872, width: 350, height: 195 });
    assert.deepStrictEqual(clampToWorkArea({ x: 100, y: 2000, width: 350, height: 195 }, SECOND),
        { x: -350, y: 845, width: 350, height: 195 });
    assert.deepStrictEqual(clampToWorkArea({ x: -5000, y: -5000, width: 350, height: 195 }, SECOND),
        { x: -1920, y: 0, width: 350, height: 195 });
    const inside = { x: 400, y: 300, width: 350, height: 195 };
    assert.deepStrictEqual(clampToWorkArea(inside, WORK), inside);

    assert.strictEqual(visibleFraction(inside, WORK), 1);
    assert.strictEqual(visibleFraction({ x: -175, y: 0, width: 350, height: 100 }, WORK), 0.5);
    // Beside, below and diagonally off the display: nothing shows, exactly.
    assert.strictEqual(visibleFraction({ x: 5000, y: 0, width: 350, height: 100 }, WORK), 0);
    assert.strictEqual(visibleFraction({ x: 0, y: 5000, width: 350, height: 100 }, WORK), 0);
    assert.strictEqual(visibleFraction({ x: -5000, y: -5000, width: 350, height: 100 }, WORK), 0);
    assert.strictEqual(visibleFraction({ x: 1707, y: 0, width: 350, height: 100 }, WORK), 0, 'touching is not overlapping');
    assert.strictEqual(visibleFraction({ x: 0, y: 0, width: 0, height: 100 }, WORK), 0);
    assert.strictEqual(visibleFraction({ x: 0, y: 0, width: 350, height: 0 }, WORK), 0);
    assert.strictEqual(visibleFraction({ x: 0, y: 969, width: 350, height: 100 }, WORK), 0.5);

    assert.strictEqual(findWorkArea({ x: -500, y: 300, width: 350, height: 195 }, [WORK, SECOND]), SECOND);
    assert.strictEqual(findWorkArea({ x: -300, y: 300, width: 350, height: 195 }, [WORK, SECOND]), SECOND,
        'the display that shows most of the window wins');
    assert.strictEqual(findWorkArea({ x: -100, y: 300, width: 350, height: 195 }, [WORK, SECOND]), WORK);
    assert.strictEqual(findWorkArea({ x: -175, y: 2000, width: 350, height: 195 }, [WORK, SECOND]), null, 'below every display');
    assert.strictEqual(findWorkArea({ x: -500, y: 300, width: 350, height: 195 }, [WORK]), null, 'the monitor it was on is gone');
    assert.strictEqual(findWorkArea(inside, []), null);
    assert.strictEqual(findWorkArea(inside, null), null);
    assert.strictEqual(findWorkArea(inside, [null, { x: 'a' }, WORK]), WORK, 'malformed display entries are skipped');
    assert.strictEqual(findWorkArea({ x: -176, y: 0, width: 350, height: 100 }, [WORK]), null, 'just under half');
    assert.strictEqual(findWorkArea({ x: -175, y: 0, width: 350, height: 100 }, [WORK]), WORK, 'exactly half is enough');
}

function testASavedSpotNeedsADisplay() {
    const screen = { strip: STRIP, workAreas: [WORK, SECOND], primaryWorkArea: WORK };
    const corner = { x: 1337, y: 999, anchor: 'bottom' };
    const restored = (saved, on = screen) => initialSpot({ saved, ...on });
    const kept = (saved, on) => assert.deepStrictEqual(restored(saved, on), { spot: saved, restored: true }, JSON.stringify(saved));
    const dropped = (saved, on) => assert.deepStrictEqual(restored(saved, on), { spot: corner, restored: false }, JSON.stringify(saved));

    for (const spot of [{ x: 100, y: 100, anchor: 'top' }, corner, { x: -1000, y: 500, anchor: 'top' }]) kept(spot);
    // What counts is the strip next to the kept edge (the smallest window there
    // can be), so the answer does not depend on how tall the window was:
    // a short window left low on the screen is on the screen.
    kept({ x: 100, y: 939, anchor: 'top' }); // the 80 px strip just fits
    kept({ x: 100, y: 979, anchor: 'top' }); // exactly half of it shows
    dropped({ x: 100, y: 980, anchor: 'top' }); // one pixel less
    kept({ x: 100, y: 40, anchor: 'bottom' });
    dropped({ x: 100, y: 39, anchor: 'bottom' });
    kept({ x: 1532, y: 500, anchor: 'top' }); // half over the right edge
    dropped({ x: 1533, y: 500, anchor: 'top' });
    // The spot is kept as it is: showing it inside the screen is placeAt's job.
    assert.deepStrictEqual(placeAt(restored({ x: 1532, y: 500, anchor: 'top' }).spot, MINIMAL, WORK),
        { x: 1357, y: 500, width: 350, height: 112 });
    assert.deepStrictEqual(placeAt(restored({ x: 100, y: 979, anchor: 'top' }).spot, MINIMAL, WORK),
        { x: 100, y: 907, width: 350, height: 112 });
    dropped({ x: 1532, y: 979, anchor: 'top' }); // half of half: a quarter shows
    // Straddling two displays: one of them has to show half.
    const alone = { strip: STRIP, workAreas: [WORK], primaryWorkArea: WORK };
    kept({ x: -176, y: 500, anchor: 'top' }); // the larger part is on the second display
    dropped({ x: -176, y: 500, anchor: 'top' }, alone);
    kept({ x: -175, y: 500, anchor: 'top' }, alone);
    // The monitor it was on is gone, or the list of displays is unusable.
    dropped({ x: -1000, y: 500, anchor: 'top' }, alone);
    dropped({ x: 5000, y: 300, anchor: 'top' });
    dropped({ x: 100, y: 100, anchor: 'top' }, { strip: STRIP, workAreas: [], primaryWorkArea: WORK });
    // The default is the corner of the primary display, whatever else is connected.
    assert.deepStrictEqual(restored(undefined, { strip: STRIP, workAreas: [SECOND, WORK], primaryWorkArea: SECOND }),
        { spot: { x: -370, y: 1020, anchor: 'bottom' }, restored: false });
}

function testSavedPositions() {
    assert.deepStrictEqual(parseSavedPosition({ x: 10.4, y: 20.6, anchor: 'bottom' }), { x: 10, y: 21, anchor: 'bottom' });
    assert.deepStrictEqual(parseSavedPosition({ x: 10, y: 20 }), { x: 10, y: 20, anchor: 'top' });
    assert.deepStrictEqual(parseSavedPosition({ x: 10, y: 20, anchor: 'sideways' }), { x: 10, y: 20, anchor: 'top' });
    for (const bad of [null, undefined, 'x', 5, {}, { x: 1 }, { x: '1', y: 2 }, { x: NaN, y: 2 }, { x: 1e9, y: 2 }, { x: 1, y: -1e9 }]) {
        assert.strictEqual(parseSavedPosition(bad), null, JSON.stringify(bad));
    }
    assert.deepStrictEqual(positionToSave({ x: 10.4, y: 20.6, anchor: 'bottom' }), { x: 10, y: 21, anchor: 'bottom' });
    assert.deepStrictEqual(positionToSave({ x: 1, y: 2, anchor: 'nonsense' }), { x: 1, y: 2, anchor: 'top' });

    const screen = { strip: STRIP, workAreas: [WORK, SECOND], primaryWorkArea: WORK };
    const corner = { x: 1337, y: 999, anchor: 'bottom' };
    assert.deepStrictEqual(initialSpot({ saved: undefined, ...screen }), { spot: corner, restored: false });
    assert.deepStrictEqual(initialSpot({ saved: 'damaged', ...screen }), { spot: corner, restored: false });
    assert.deepStrictEqual(initialSpot({ saved: { x: 5000, y: 300, anchor: 'top' }, ...screen }), { spot: corner, restored: false },
        'a position on a missing monitor falls back to the default');
    assert.deepStrictEqual(initialSpot({ saved: { x: 100, y: 100, anchor: 'top' }, ...screen }),
        { spot: { x: 100, y: 100, anchor: 'top' }, restored: true });
    assert.deepStrictEqual(initialSpot({ saved: { x: -1000, y: 500, anchor: 'bottom' }, ...screen }),
        { spot: { x: -1000, y: 500, anchor: 'bottom' }, restored: true }, 'the second monitor is still there');

    // What is saved is restored unchanged, at any content height: a restart
    // must not move a window by a single pixel.
    for (const size of [STRIP, MINIMAL, SMALL, SETTINGS]) {
        const lowest = 1019 - size.height;
        // Everywhere a window of this size can be while fully on the screen,
        // including just inside and just outside the docking distance.
        for (const [x, y] of [[100, 100], [100, Math.min(850, lowest)], [100, 400], [1357, 0], [0, lowest],
            [500, lowest - 30], [500, lowest - 48], [500, lowest - 49], [700, lowest - 150]]) {
            const before = { x, y, width: 350, height: size.height };
            const spot = spotOf(before, pickAnchor(before, WORK));
            const restored = initialSpot({ saved: positionToSave(spot), ...screen });
            assert.deepStrictEqual(restored, { spot, restored: true });
            assert.deepStrictEqual(placeAt(restored.spot, size, WORK), before, `${x},${y} at ${size.height} px`);
        }
    }
}

function testContentHeightLimits() {
    assert.strictEqual(clampContentHeight(195.2, { min: 80, max: 1000 }), 195);
    assert.strictEqual(clampContentHeight(195.5, { min: 80, max: 1000 }), 196);
    assert.strictEqual(clampContentHeight(5, { min: 80, max: 1000 }), 80);
    assert.strictEqual(clampContentHeight(1e9, { min: 80, max: 1000 }), 1000);
    for (const bad of [NaN, Infinity, '195', null, undefined, {}, [195]]) {
        assert.strictEqual(clampContentHeight(bad, { min: 80, max: 1000 }), null, String(bad));
    }
}

module.exports = function run() {
    testDefaultSpotIsDockedInTheCorner();
    testContentChangesKeepTheSpot();
    testSpotsRoundTripThroughBounds();
    testDocking();
    testClampAndVisibility();
    testASavedSpotNeedsADisplay();
    testSavedPositions();
    testContentHeightLimits();
    process.stdout.write('  window-geometry: spots, anchoring, clamping, multi-display recovery and pixel-exact restore\n');
};
