// Pure window-placement maths for the small always-on-top status window.
// All rectangles are { x, y, width, height } in DIP; a "work area" is the part
// of a display that is not covered by the taskbar / dock / menu bar.
//
// The window grows and shrinks with its content (settings panel, minimal
// mode). What stays fixed is its SPOT: { x, y, anchor }, where `y` is the edge
// that does not move when the height changes (the top edge for 'top', the
// bottom edge for 'bottom'). A spot says where the user put the window without
// saying how tall it is, so nothing here can drift with the content height.
// The spot is also what is saved to disk. Only a drag changes it: when the
// screen changes, the window is shown inside the screen there is (placeAt),
// and it is back at its spot when the screen is.

const DEFAULT_MARGIN = 20;
// A window whose bottom edge is this close to the bottom of the work area is
// treated as docked there (the default position is), so it grows upwards like
// a tray flyout instead of pushing its lower part under the taskbar.
const DOCK_DISTANCE = 48;
// At least this much of the window's kept strip must be on a display for a
// spot to count as being on that display.
const MIN_VISIBLE = 0.5;

function isRect(rect) {
    return !!rect && ['x', 'y', 'width', 'height'].every((key) => Number.isFinite(rect[key]));
}

/**
 * Move and, if needed, shrink a rectangle so that it lies fully inside a work area.
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function clampToWorkArea(bounds, workArea) {
    const width = Math.min(bounds.width, workArea.width);
    const height = Math.min(bounds.height, workArea.height);
    const maxX = workArea.x + workArea.width - width;
    const maxY = workArea.y + workArea.height - height;
    return {
        x: Math.min(Math.max(bounds.x, workArea.x), maxX),
        y: Math.min(Math.max(bounds.y, workArea.y), maxY),
        width,
        height,
    };
}

/**
 * The rectangle a window of this size covers at a spot, before any clamping.
 * @param {{x:number,y:number,anchor:'top'|'bottom'}} spot
 * @param {{width:number,height:number}} size
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function rectAt(spot, size) {
    return {
        x: spot.x,
        y: spot.anchor === 'bottom' ? spot.y - size.height : spot.y,
        width: size.width,
        height: size.height,
    };
}

/**
 * Bounds for the window at a spot. The kept edge stays where it is; if the
 * window does not fit there, it is moved by the smallest amount that brings
 * it fully on screen (and cut to the work area if it is taller).
 * Always computed from the spot, so opening and closing the settings panel
 * returns the window to exactly where it was.
 * @param {{x:number,y:number,anchor:'top'|'bottom'}} spot
 * @param {{width:number,height:number}} size
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function placeAt(spot, size, workArea) {
    return clampToWorkArea(rectAt(spot, size), workArea);
}

/**
 * The spot of a window that covers `bounds`.
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {'top'|'bottom'} anchor
 * @returns {{x:number,y:number,anchor:'top'|'bottom'}}
 */
function spotOf(bounds, anchor) {
    const kept = anchor === 'bottom' ? 'bottom' : 'top';
    return { x: bounds.x, y: kept === 'bottom' ? bounds.y + bounds.height : bounds.y, anchor: kept };
}

/**
 * Which edge of the window stays put when its height changes.
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @returns {'top'|'bottom'}
 */
function pickAnchor(bounds, workArea) {
    const gapBelow = (workArea.y + workArea.height) - (bounds.y + bounds.height);
    return gapBelow <= DOCK_DISTANCE ? 'bottom' : 'top';
}

/**
 * First spot of the window: docked in the bottom-right corner of the work area.
 * Uses the work area's origin, so a taskbar on the top or left edge is respected.
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {number} width
 * @param {number} [margin]
 * @returns {{x:number,y:number,anchor:'bottom'}}
 */
function defaultSpot(workArea, width, margin = DEFAULT_MARGIN) {
    return {
        x: Math.max(workArea.x, workArea.x + workArea.width - width - margin),
        y: Math.max(workArea.y, workArea.y + workArea.height - margin),
        anchor: 'bottom',
    };
}

/**
 * Share of a rectangle's area that lies inside a work area.
 * @returns {number} 0 to 1
 */
function visibleFraction(bounds, workArea) {
    const width = Math.min(bounds.x + bounds.width, workArea.x + workArea.width) - Math.max(bounds.x, workArea.x);
    const height = Math.min(bounds.y + bounds.height, workArea.y + workArea.height) - Math.max(bounds.y, workArea.y);
    if (width <= 0 || height <= 0) return 0;
    return (width * height) / (bounds.width * bounds.height);
}

/**
 * The work area that shows most of a rectangle, if any shows enough of it.
 * @param {{x:number,y:number,width:number,height:number}} bounds
 * @param {Array<{x:number,y:number,width:number,height:number}>} workAreas
 * @returns {{x:number,y:number,width:number,height:number}|null}
 */
function findWorkArea(bounds, workAreas) {
    const ranked = (Array.isArray(workAreas) ? workAreas : [])
        .filter(isRect)
        .map((workArea) => ({ workArea, visible: visibleFraction(bounds, workArea) }))
        .sort((a, b) => b.visible - a.visible);
    return ranked.length && ranked[0].visible >= MIN_VISIBLE ? ranked[0].workArea : null;
}

/**
 * The part of the window next to its kept edge: what is there at every
 * height. Decisions about a spot (is it on a display? which one?) look at
 * this strip, never at the whole window, so they do not depend on how tall
 * the window happens to be at that moment.
 * @param {{x:number,y:number,anchor:'top'|'bottom'}} spot
 * @param {{width:number,height:number}} strip  window width and smallest window height
 * @returns {{x:number,y:number,width:number,height:number}}
 */
function keptStrip(spot, strip) {
    return rectAt(spot, strip);
}

/**
 * Validate a window position read from disk.
 * @param {unknown} saved  expected { x, y, anchor }
 * @returns {{x:number,y:number,anchor:'top'|'bottom'}|null}
 */
function parseSavedPosition(saved) {
    if (!saved || typeof saved !== 'object') return null;
    if (!Number.isFinite(saved.x) || !Number.isFinite(saved.y)) return null;
    // Far outside any plausible desktop: a damaged file, not a monitor layout.
    if (Math.abs(saved.x) > 100000 || Math.abs(saved.y) > 100000) return null;
    return { x: Math.round(saved.x), y: Math.round(saved.y), anchor: saved.anchor === 'bottom' ? 'bottom' : 'top' };
}

/**
 * Where the window starts: the saved spot if a connected display shows at
 * least half of its kept strip, else the default corner of the primary
 * display (a position from a monitor layout that is gone helps nobody).
 * @param {object} input
 * @param {unknown} input.saved
 * @param {{width:number,height:number}} input.strip
 * @param {Array<{x:number,y:number,width:number,height:number}>} input.workAreas  all displays
 * @param {{x:number,y:number,width:number,height:number}} input.primaryWorkArea
 * @returns {{ spot: {x:number,y:number,anchor:'top'|'bottom'}, restored: boolean }}
 */
function initialSpot({ saved, strip, workAreas, primaryWorkArea }) {
    const position = parseSavedPosition(saved);
    const onADisplay = position !== null && findWorkArea(keptStrip(position, strip), workAreas) !== null;
    return onADisplay
        ? { spot: position, restored: true }
        : { spot: defaultSpot(primaryWorkArea, strip.width), restored: false };
}

/**
 * What to store so the spot can be restored: whole numbers only.
 * @param {{x:number,y:number,anchor:'top'|'bottom'}} spot
 * @returns {{x:number,y:number,anchor:'top'|'bottom'}}
 */
function positionToSave(spot) {
    return { x: Math.round(spot.x), y: Math.round(spot.y), anchor: spot.anchor === 'bottom' ? 'bottom' : 'top' };
}

/**
 * Coerce a content height requested by the renderer to a sane integer.
 * @param {unknown} value
 * @param {{ min: number, max: number }} limits
 * @returns {number|null} null when the value is not a number
 */
function clampContentHeight(value, { min, max }) {
    if (!Number.isFinite(value)) return null; // also everything that is not a number
    return Math.min(max, Math.max(min, Math.round(value)));
}

module.exports = {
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
};
