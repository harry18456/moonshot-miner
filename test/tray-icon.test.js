// The tray icon: which picture it gets, what its menu says and does, and that a
// desktop without a tray does not stop the app.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createTrayIcon, trayIconFile } = require('../lib/tray-icon');
const { createTranslator } = require('../lib/i18n');

const GOOD = path.join('app', 'assets', 'tray.png');
const FALLBACK = path.join('app', 'icon.png');

// Everything createTrayIcon needs, with the state a case wants to steer.
function setup({ readable = [GOOD, FALLBACK], throwing = [], trayWorks = true, iconPaths = [GOOD, FALLBACK], platform = 'win32' } = {}) {
    const world = {
        running: false, visible: false, locale: 'en',
        trays: [], logged: [], called: [],
        get tray() { return world.trays[world.trays.length - 1]; },
        get menu() { return world.tray.menus[world.tray.menus.length - 1]; },
        labels: () => world.menu.template.map((item) => (item.type === 'separator' ? '---' : item.label)),
        // A click the way Electron delivers it: with the item, the window and the event.
        click: (label) => world.menu.template.find((item) => item.label === label).click({ label }, undefined, { shiftKey: false }),
    };
    class Tray {
        constructor(image) {
            if (!trayWorks) throw new Error('no system tray on this desktop');
            Object.assign(this, { image, menus: [], toolTips: [], handlers: {}, destroyed: false });
            world.trays.push(this);
        }

        setContextMenu(menu) { this.menus.push(menu); }

        setToolTip(text) { this.toolTips.push(text); }

        on(name, handler) { this.handlers[name] = handler; }

        isDestroyed() { return this.destroyed; }
    }
    const log = (level) => (event, fields) => world.logged.push({ level, event, fields });
    const action = (name) => (...args) => world.called.push([name, ...args]);
    world.icon = createTrayIcon({
        Tray,
        Menu: { buildFromTemplate: (template) => ({ template }) },
        nativeImage: {
            createFromPath(file) {
                if (throwing.includes(file)) throw new Error(`cannot decode ${file}`);
                return { file, isEmpty: () => !readable.includes(file) };
            },
            createEmpty: () => ({ file: null, isEmpty: () => true }),
        },
        iconPaths,
        platform,
        logger: { warn: log('warn'), error: log('error') },
        t: (key, params) => createTranslator(world.locale)(key, params),
        isRunning: () => world.running,
        isWindowVisible: () => world.visible,
        actions: {
            toggleWindow: action('toggleWindow'), start: action('start'), stop: action('stop'),
            openLogs: action('openLogs'), quit: action('quit'),
        },
    });
    return world;
}

function usesTheFirstReadablePicture() {
    const best = setup();
    assert.strictEqual(best.tray.image.file, GOOD);
    assert.deepStrictEqual(best.logged, []);
    assert.strictEqual(best.icon.available, true);

    // A packaged build without the small icon falls back to the large one, and says so.
    const fallback = setup({ readable: [FALLBACK] });
    assert.strictEqual(fallback.tray.image.file, FALLBACK);
    assert.deepStrictEqual(fallback.logged, [{ level: 'warn', event: 'tray_icon_unreadable', fields: { file: 'tray.png' } }],
        'the log names the file, not the folder it is in');

    const broken = setup({ throwing: [GOOD] });
    assert.strictEqual(broken.tray.image.file, FALLBACK);
    assert.strictEqual(broken.logged.length, 1);
    assert.strictEqual(broken.logged[0].fields.file, 'tray.png');
    assert.match(broken.logged[0].fields.error.message, /cannot decode/);

    // Nothing usable: an empty picture still gives a tray that works.
    const none = setup({ readable: [] });
    assert.strictEqual(none.tray.image.file, null);
    assert.strictEqual(none.logged.length, 2);
    assert.strictEqual(none.icon.available, true);
    assert.deepStrictEqual(none.labels().length, 6);
    assert.strictEqual(setup({ iconPaths: [] }).tray.image.file, null);
}

function theMenuFollowsTheState() {
    const world = setup();
    assert.deepStrictEqual(world.labels(), ['Show window', 'Start mining', '---', 'Open log folder', '---', 'Quit Moonshot Miner']);
    assert.strictEqual(world.tray.menus.length, 1, 'built once at creation');

    world.visible = true;
    world.running = true;
    assert.strictEqual(world.labels()[0], 'Show window', 'nothing changes until it is refreshed');
    world.icon.refreshMenu();
    assert.deepStrictEqual(world.labels(), ['Hide window', 'Stop mining', '---', 'Open log folder', '---', 'Quit Moonshot Miner']);

    world.visible = false;
    world.icon.refreshMenu();
    assert.deepStrictEqual(world.labels().slice(0, 2), ['Show window', 'Stop mining']);

    // The language is read at every refresh.
    world.locale = 'zh-TW';
    world.running = false;
    world.icon.refreshMenu();
    assert.deepStrictEqual(world.labels(), ['顯示視窗', '開始挖礦', '---', '開啟紀錄資料夾', '---', '結束 Moonshot Miner']);
}

function everyItemDoesWhatItSays() {
    const world = setup();
    world.click('Show window');
    world.click('Start mining');
    world.click('Open log folder');
    world.click('Quit Moonshot Miner');
    assert.deepStrictEqual(world.called, [['toggleWindow'], ['start'], ['openLogs'], ['quit']],
        'in order, and without the arguments Electron hands to a click');

    world.called.length = 0;
    world.running = true;
    world.visible = true;
    world.icon.refreshMenu();
    world.click('Stop mining');
    world.click('Hide window');
    assert.deepStrictEqual(world.called, [['stop'], ['toggleWindow']]);

    // A menu that is open does what its label says, even if mining stopped meanwhile.
    world.called.length = 0;
    world.running = false;
    world.click('Stop mining');
    assert.deepStrictEqual(world.called, [['stop']]);

    world.called.length = 0;
    world.tray.handlers.click({}, { x: 0, y: 0, width: 16, height: 16 });
    assert.deepStrictEqual(world.called, [['toggleWindow']], 'a left click on the icon');
    assert.deepStrictEqual(Object.keys(setup({ platform: 'linux' }).tray.handlers), ['click']);
    // On macOS a click opens the menu, and Electron reports the click as well:
    // acting on it would show or hide the window each time the menu opens.
    const mac = setup({ platform: 'darwin' });
    assert.deepStrictEqual(Object.keys(mac.tray.handlers), [], 'the menu is the way in');
    assert.strictEqual(mac.labels()[0], 'Show window');
}

function theToolTipIsSetOnlyWhenItChanges() {
    const world = setup();
    assert.deepStrictEqual(world.tray.toolTips, [], 'none until the app gives one');
    world.icon.setToolTip('Moonshot Miner: Idle');
    world.icon.setToolTip('Moonshot Miner: Idle');
    world.icon.setToolTip('Moonshot Miner: Mining, 5.00 kH/s');
    world.icon.setToolTip('Moonshot Miner: Mining, 5.00 kH/s');
    world.icon.setToolTip('Moonshot Miner: Idle');
    assert.deepStrictEqual(world.tray.toolTips,
        ['Moonshot Miner: Idle', 'Moonshot Miner: Mining, 5.00 kH/s', 'Moonshot Miner: Idle']);
}

// What a file really is, read from its first bytes: a picture saved under the
// wrong name shows as a grey square in the tray.
function kindOf(file) {
    const head = fs.readFileSync(file).subarray(0, 8).toString('hex');
    if (head === '89504e470d0a1a0a') return 'png';
    if (head.startsWith('00000100')) return 'ico';
    return `unknown (${head})`;
}

function everyPlatformHasItsOwnPicture() {
    // Windows reads the size it needs from an .ico; macOS picks the plain or
    // the @2x file by screen density; Linux panels scale one larger picture.
    assert.strictEqual(trayIconFile('win32'), 'tray.ico');
    assert.strictEqual(trayIconFile('darwin'), 'tray-mac.png');
    assert.strictEqual(trayIconFile('linux'), 'tray.png');
    assert.strictEqual(trayIconFile('freebsd'), 'tray.png');
    assert.strictEqual(trayIconFile('constructor'), 'tray.png', 'an inherited member is not a file name');

    const root = path.join(__dirname, '..');
    for (const file of ['tray.ico', 'tray-mac.png', 'tray-mac@2x.png', 'tray.png']) {
        assert.strictEqual(kindOf(path.join(root, 'assets', file)), path.extname(file).slice(1), file);
    }
    // The fallback, and the picture of the notifications and the installers.
    assert.strictEqual(kindOf(path.join(root, 'icon.png')), 'png');
}

function aDestroyedTrayIsLeftAlone() {
    const world = setup();
    world.tray.destroyed = true; // the app is closing
    assert.doesNotThrow(() => world.icon.refreshMenu());
    assert.doesNotThrow(() => world.icon.setToolTip('Moonshot Miner: Idle'));
    assert.strictEqual(world.tray.menus.length, 1);
    assert.deepStrictEqual(world.tray.toolTips, []);
}

function aDesktopWithoutATrayStillWorks() {
    const world = setup({ trayWorks: false });
    assert.strictEqual(world.icon.available, false, 'the app shows its window instead');
    assert.strictEqual(world.trays.length, 0);
    assert.strictEqual(world.logged.length, 1);
    assert.strictEqual(world.logged[0].level, 'error');
    assert.strictEqual(world.logged[0].event, 'tray_failed');
    assert.match(world.logged[0].fields.error.message, /no system tray/);
    assert.doesNotThrow(() => world.icon.refreshMenu());
    assert.doesNotThrow(() => world.icon.setToolTip('Moonshot Miner: Idle'));
}

module.exports = function run() {
    usesTheFirstReadablePicture();
    everyPlatformHasItsOwnPicture();
    theMenuFollowsTheState();
    everyItemDoesWhatItSays();
    theToolTipIsSetOnlyWhenItChanges();
    aDestroyedTrayIsLeftAlone();
    aDesktopWithoutATrayStillWorks();
    process.stdout.write('  tray-icon: picture per platform and fallback, menu labels and actions per state, tooltip, missing tray\n');
};
