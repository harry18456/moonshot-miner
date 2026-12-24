// The system-tray icon: its picture, its tooltip and its right-click menu.
// Electron's classes are injected, so the menu logic runs in plain Node tests.

const path = require('path');

// Windows reads the size it needs from an .ico (a .png would be stretched from
// one size). macOS takes tray-mac.png or tray-mac@2x.png by screen density.
// Everything else gets one larger picture that the panel scales down.
const PLATFORM_FILES = Object.freeze({ win32: 'tray.ico', darwin: 'tray-mac.png' });
const DEFAULT_FILE = 'tray.png';

/**
 * @param {string} platform  process.platform
 * @returns {string} file name of the tray picture in assets/
 */
function trayIconFile(platform) {
    return Object.hasOwn(PLATFORM_FILES, platform) ? PLATFORM_FILES[platform] : DEFAULT_FILE;
}

// The first candidate that can be read as a picture.
function loadImage({ nativeImage, iconPaths, logger }) {
    for (const file of iconPaths) {
        try {
            const image = nativeImage.createFromPath(file);
            if (!image.isEmpty()) return image;
            logger.warn('tray_icon_unreadable', { file: path.basename(file) });
        } catch (error) {
            logger.warn('tray_icon_unreadable', { file: path.basename(file), error });
        }
    }
    // new Tray() throws on a missing image; an empty one gives an
    // invisible but working icon, which is still better than no tray.
    return nativeImage.createEmpty();
}

/**
 * @param {object} deps
 * @param {Function} deps.Tray            Electron's Tray class
 * @param {{ buildFromTemplate: Function }} deps.Menu
 * @param {{ createFromPath: Function, createEmpty: Function }} deps.nativeImage
 * @param {string[]} deps.iconPaths       candidates, best first
 * @param {string} deps.platform          process.platform
 * @param {{ warn: Function, error: Function }} deps.logger
 * @param {(key: string) => string} deps.t   current-language text
 * @param {() => boolean} deps.isRunning
 * @param {() => boolean} deps.isWindowVisible
 * @param {{ toggleWindow: Function, start: Function, stop: Function, openLogs: Function, quit: Function }} deps.actions
 * @returns {{ available: boolean, refreshMenu: () => void, setToolTip: (text: string) => void }}
 *   `available` is false when the desktop has no tray (some Linux setups);
 *   the other two methods then do nothing.
 */
function createTrayIcon({ Tray, Menu, nativeImage, iconPaths, platform, logger, t, isRunning, isWindowVisible, actions }) {
    let tray = null;
    try {
        tray = new Tray(loadImage({ nativeImage, iconPaths, logger }));
    } catch (error) {
        logger.error('tray_failed', { error });
    }

    const usable = () => tray !== null && !tray.isDestroyed();
    let lastToolTip = null;

    function refreshMenu() {
        if (!usable()) return;
        const running = isRunning();
        tray.setContextMenu(Menu.buildFromTemplate([
            { label: isWindowVisible() ? t('tray.hide') : t('tray.show'), click: () => actions.toggleWindow() },
            { label: running ? t('tray.stop') : t('tray.start'), click: () => (running ? actions.stop() : actions.start()) },
            { type: 'separator' },
            { label: t('tray.logs'), click: () => actions.openLogs() },
            { type: 'separator' },
            { label: t('tray.quit'), click: () => actions.quit() },
        ]));
    }

    if (usable()) {
        // A click on the icon shows or hides the window. Not on macOS: there a
        // click opens the menu, and Electron reports the click as well, so the
        // window would change each time the menu opens. Linux app indicators
        // deliver no click at all. On both, the menu is the way in.
        if (platform !== 'darwin') tray.on('click', () => actions.toggleWindow());
        refreshMenu();
    }

    return {
        available: usable(),
        refreshMenu,
        setToolTip(text) {
            // Called about once a second while mining: skip the repeats.
            if (!usable() || text === lastToolTip) return;
            lastToolTip = text;
            tray.setToolTip(text);
        },
    };
}

module.exports = { createTrayIcon, trayIconFile };
