// End-to-end driver. Preloaded into the Electron main process
// (`electron -r test/e2e/driver.js . --user-data-dir=<dir>`), it lets the real
// app start and then uses it the way a person does: through the page.
// The outcome of every step goes to the file named by MOONSHOT_E2E_RESULT;
// test/e2e/run.js starts this, provides the stand-in pool and judges the rest.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { app, BrowserWindow, screen } = require('electron');
const { createTranslator, formatHashrate } = require('../../lib/i18n');
const { MAX_HEIGHT } = require('../../lib/status-window');
const { WALLET } = require('../worker-harness');

const RESULT_FILE = process.env.MOONSHOT_E2E_RESULT;
// Optional: a folder that gets a picture of the page at each stage, to look
// at the design without clicking through the app by hand.
const SHOT_DIR = process.env.MOONSHOT_E2E_SHOTS;
const SHOT_DELAY_MS = 300;
const WINDOW_WIDTH = 350;
const MARGIN = 20;
// getBounds() can be a pixel off what was set on a scaled display.
const PIXEL = 1;
const POLL_MS = 100;
// A window that has the right height must also keep it this long.
const SETTLE_MS = 400;
// The page tolerates a window this much shorter than its content (renderer.js).
const SCROLL_SLACK_PX = 2;
const STEP_TIMEOUT_MS = 20000;
const SHARE_TIMEOUT_MS = 90000;
const RUN_TIMEOUT_MS = 170000;
// One wrong character at the end: the checksum no longer fits.
const TYPO = `${WALLET.slice(0, -1)}${WALLET.endsWith('b') ? 'c' : 'b'}`;

const steps = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The work area at the moment the app chose its corner. It can change right
// after that: on macOS the Dock shrinks a little to make room for the icon of
// the app that has just started.
let areaAtStart = null;
app.once('browser-window-created', () => { areaAtStart = screen.getPrimaryDisplay().workArea; });

// The test must not take the keyboard away from whoever is using this computer.
BrowserWindow.prototype.show = function show() {
    this.showInactive();
};

function finish(error) {
    const failure = error ? String(error && error.stack ? error.stack : error) : null;
    try {
        fs.writeFileSync(RESULT_FILE, JSON.stringify({ steps, failure }, null, 2));
    } catch (_) { /* the runner reports a missing result */ }
    app.quit();
}

async function waitUntil(what, read, accept, timeoutMs = STEP_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const seen = await read();
        if (accept(seen)) return seen;
        if (Date.now() > deadline) throw new Error(`${what}: not within ${timeoutMs} ms; last seen ${JSON.stringify(seen)}`);
        await sleep(POLL_MS);
    }
}

async function step(name, body) {
    const startedAt = Date.now();
    try {
        const detail = await body();
        steps.push({ name, ok: true, ms: Date.now() - startedAt, detail: detail || '' });
    } catch (error) {
        steps.push({ name, ok: false, ms: Date.now() - startedAt, detail: String(error && error.message) });
        throw error; // the later steps build on this one
    }
}

// --- Functions that run inside the page -----------------------------------------

function snapshot() {
    const element = (id) => document.getElementById(id);
    const shown = (id) => (element(id).hidden ? '' : element(id).textContent);
    return {
        lang: document.documentElement.lang,
        title: document.title,
        status: element('status-text').textContent,
        hashrate: element('hashrate').textContent,
        detail: element('detail').textContent,
        counts: element('share-counts').textContent,
        button: element('toggle-mining-btn').textContent,
        settingsOpen: !element('settings-panel').hidden,
        walletError: shown('wallet-error'),
        saveError: shown('save-error'),
        saveBottom: Math.ceil(element('save-config-btn').getBoundingClientRect().bottom),
        viewport: window.innerHeight,
        contentHeight: Math.ceil(element('container').scrollHeight),
        // What the page decided: is the content taller than the window can get?
        scrolls: element('container').classList.contains('scrolls'),
        scrollbar: element('container').offsetWidth > element('container').clientWidth,
        textWidth: element('detail').clientWidth,
        // Rows whose text spills out of their box, over the row below.
        squeezed: [...element('container').children]
            .filter((row) => !row.hidden && row.scrollHeight > row.clientHeight + 1)
            .map((row) => row.id || row.className),
        version: element('app-version').textContent,
    };
}

// Two frames later the page has drawn what the script just changed.
function nextFrame() {
    return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

function click(id) {
    document.getElementById(id).click();
}

// Makes the content taller than any screen, the way a small display does.
function stretch(pixels) {
    const spacer = document.createElement('div');
    spacer.id = 'e2e-spacer';
    spacer.style.height = `${pixels}px`;
    document.getElementById('container').prepend(spacer);
}

function unstretch() {
    document.getElementById('e2e-spacer').remove();
}

function scrollToEnd() {
    const container = document.getElementById('container');
    container.scrollTop = container.scrollHeight;
    return {
        scrolled: container.scrollTop,
        saveBottom: Math.ceil(document.getElementById('save-config-btn').getBoundingClientRect().bottom),
        viewport: window.innerHeight,
    };
}

function type(id, value) {
    const element = document.getElementById(id);
    element.value = value;
    element.dispatchEvent(new Event('input', { bubbles: true }));
}

async function probeLockdown(url) {
    const inline = document.createElement('script');
    inline.textContent = 'window.inlineScriptRan = true';
    document.head.appendChild(inline);
    let evaluated = 'blocked';
    try {
        // eslint-disable-next-line no-eval
        if ((0, eval)('1 + 1') === 2) evaluated = 'allowed';
    } catch (_) { /* refused by the content security policy */ }
    let popup = 'blocked';
    try {
        if (window.open(`${url}popup`)) popup = 'allowed';
    } catch (_) { /* refused */ }
    return {
        node: [typeof require, typeof process, typeof module, typeof Buffer].join(','),
        api: Object.keys(window.api).sort().join(','),
        inlineScript: window.inlineScriptRan === true ? 'allowed' : 'blocked',
        evaluated,
        popup,
        request: await fetch(`${url}fetch`).then(() => 'allowed', () => 'blocked'),
        image: await new Promise((resolve) => {
            const image = new Image();
            image.onload = () => resolve('allowed');
            image.onerror = () => resolve('blocked');
            image.src = `${url}image.png`;
        }),
    };
}

function navigateAway(url) {
    window.location.href = `${url}navigate`;
}

// --- Helpers that run here, in the main process ------------------------------------

const inPage = (win, fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
const look = (win) => inPage(win, snapshot);
const workAreaOf = (bounds) => screen.getDisplayMatching(bounds).workArea;
// The tallest the window gets: the screen it is on, or the app's own limit on
// a screen that is taller than that.
const roomOf = (bounds) => Math.min(workAreaOf(bounds).height, MAX_HEIGHT);
const close = (a, b) => Math.abs(a - b) <= PIXEL;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
// The two numbers of "Accepted 3 · Rejected 0", whatever the language.
const countsOf = (page) => (page.counts.match(/\d+/g) || []).map(Number);

function assertInside(bounds, area) {
    assert.ok(bounds.x >= area.x - PIXEL && bounds.y >= area.y - PIXEL
        && bounds.x + bounds.width <= area.x + area.width + PIXEL
        && bounds.y + bounds.height <= area.y + area.height + PIXEL,
    `the window ${JSON.stringify(bounds)} is not inside the work area ${JSON.stringify(area)}`);
}

// A picture is a convenience: a failure to take one never fails the run.
async function shot(win, name) {
    if (!SHOT_DIR) return;
    // Colours fade from one state to the next (styles.css); wait for the end.
    await sleep(SHOT_DELAY_MS);
    await inPage(win, nextFrame);
    for (let attempt = 0; attempt < 15; attempt++) {
        try {
            const image = await win.webContents.capturePage();
            if (!image.isEmpty()) {
                fs.mkdirSync(SHOT_DIR, { recursive: true });
                fs.writeFileSync(path.join(SHOT_DIR, `${name}.png`), image.toPNG());
                return;
            }
        } catch (_) { /* right after a change the compositor may have no frame yet */ }
        await sleep(200);
    }
    process.stderr.write(`no picture for ${name}\n`);
}

// The window once it has taken the height of the page content, the page has
// been given that height, and both have kept it. (The page learns its height
// late: up to 2.4 seconds were seen on Linux without a graphics card, for the
// first change after the start.)
async function fitted(win, also = () => true) {
    const read = async () => ({ bounds: win.getBounds(), page: await look(win) });
    const fits = ({ bounds, page }) => close(bounds.height, Math.min(page.contentHeight, roomOf(bounds)))
        && Math.abs(page.viewport - bounds.height) <= SCROLL_SLACK_PX && also(page);
    await waitUntil('the window to take the height of its content', read, fits);
    await sleep(SETTLE_MS);
    const seen = await waitUntil('the window to keep the height of its content', read, fits);
    assertTidy(seen);
    return seen;
}

// Holds whenever the window has settled: every row has the room its text
// needs, and there is a scrollbar exactly when the content is taller than the
// window can get.
function assertTidy({ bounds, page }) {
    const room = roomOf(bounds);
    const sizes = `${page.contentHeight} px of content, ${page.viewport} px of page, window ${JSON.stringify(bounds)}, room for ${room} px`;
    assert.deepStrictEqual(page.squeezed, [], 'a row is too short for its text, which spills over the next row');
    if (page.contentHeight <= room) {
        assert.strictEqual(page.scrolls, false, `the page scrolls although its content fits (${sizes})`);
        assert.strictEqual(page.scrollbar, false, `a scrollbar is shown although the content fits (${sizes})`);
    } else if (page.contentHeight > room + SCROLL_SLACK_PX + PIXEL) {
        assert.strictEqual(page.scrolls, true, `${page.contentHeight} px of content in ${room} px, and no way to tell that it scrolls`);
    }
}

// A page that would answer, if the content security policy let the app page ask.
function startCanary() {
    const hits = [];
    const server = http.createServer((request, response) => {
        hits.push(request.url);
        response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/plain' });
        response.end('reached');
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}/`,
        hits,
        close: () => server.close(),
    })));
}

// --- The scenario -------------------------------------------------------------------

async function scenario(win) {
    const userData = app.getPath('userData');
    const configFile = path.join(userData, 'config.json');
    const stateFile = path.join(userData, 'state.json');
    let home = null; // where the window first appeared
    let panel = null; // its bounds with the settings open
    let t = null;
    let lang = '';

    await step('the window appears in the corner, as tall as its content', async () => {
        await waitUntil('the window to appear', () => win.isVisible(), Boolean);
        const { bounds, page } = await fitted(win);
        assert.ok(close(bounds.width, WINDOW_WIDTH), `the window is ${bounds.width} px wide`);
        assertInside(bounds, workAreaOf(bounds));
        const corner = { x: areaAtStart.x + areaAtStart.width - MARGIN, y: areaAtStart.y + areaAtStart.height - MARGIN };
        assert.ok(close(bounds.x + bounds.width, corner.x) && close(bounds.y + bounds.height, corner.y),
            `not in the corner: ${JSON.stringify({ bounds, corner, areaAtStart, areaNow: workAreaOf(bounds) })}`);
        home = bounds;
        lang = page.lang;
        t = createTranslator(lang);
        return `${bounds.width}x${bounds.height} at ${bounds.x},${bounds.y}; language ${lang}`;
    });

    await step('a first run starts idle and asks for the address', async () => {
        const page = await look(win);
        assert.strictEqual(page.status, t('status.IDLE'));
        assert.strictEqual(page.detail, t('detail.noWallet'));
        assert.strictEqual(page.hashrate, formatHashrate(0));
        assert.strictEqual(page.button, t('ui.start'));
        assert.strictEqual(page.settingsOpen, false);
        assert.ok(page.version.includes(app.getVersion()), page.version);
        assert.strictEqual(readJson(configFile).config.walletAddress, '');
        await shot(win, '1-first-run');
    });

    await step('the page cannot reach Node.js, run injected code or call out', async () => {
        const canary = await startCanary();
        try {
            const probe = await inPage(win, probeLockdown, canary.url);
            assert.deepStrictEqual(probe, {
                node: 'undefined,undefined,undefined,undefined',
                api: 'bootstrap,hideWindow,onView,openLogs,quit,resize,saveConfig,startMiner,stopMiner',
                inlineScript: 'blocked', evaluated: 'blocked', popup: 'blocked', request: 'blocked', image: 'blocked',
            });
            await inPage(win, navigateAway, canary.url);
            await sleep(500);
            assert.strictEqual((await look(win)).title, 'Moonshot Miner', 'the page was navigated away');
            assert.strictEqual(BrowserWindow.getAllWindows().length, 1, 'a second window was opened');
            assert.deepStrictEqual(canary.hits, [], 'the page reached the network');
        } finally {
            canary.close();
        }
    });

    await step('Start without an address opens the settings and says what is missing', async () => {
        await inPage(win, click, 'toggle-mining-btn');
        const page = await waitUntil('the address problem to be shown', () => look(win), (seen) => seen.settingsOpen && seen.walletError);
        assert.strictEqual(page.walletError, t('error.NO_WALLET'));
        assert.strictEqual(page.button, t('ui.start'));
    });

    await step('the open settings panel is completely on screen', async () => {
        const { bounds, page } = await fitted(win, (seen) => seen.settingsOpen);
        const area = workAreaOf(bounds);
        assertInside(bounds, area);
        assert.ok(bounds.height > home.height, 'the window did not grow');
        if (page.contentHeight <= area.height) {
            assert.ok(page.saveBottom <= page.viewport, `the Save button ends at ${page.saveBottom} px in a ${page.viewport} px window`);
            assert.ok(close(bounds.y + bounds.height, home.y + home.height), 'the window grew downwards instead of upwards');
        }
        panel = bounds;
        await shot(win, '2-settings-no-address');
        return `${bounds.height} px tall, Save button ends at ${page.saveBottom} px`;
    });

    await step('an address with a typing mistake is refused and nothing is saved', async () => {
        await inPage(win, type, 'wallet-address', TYPO);
        await inPage(win, click, 'save-config-btn');
        const page = await waitUntil('the typing mistake to be reported', () => look(win), (seen) => seen.walletError === t('error.INVALID_WALLET'));
        assert.strictEqual(page.settingsOpen, true);
        assert.strictEqual(readJson(configFile).config.walletAddress, '');
        await shot(win, '3-settings-typing-mistake');
    });

    await step('a good address is saved and the window returns to its place', async () => {
        await inPage(win, type, 'wallet-address', `  ${WALLET} `);
        await inPage(win, type, 'cpu-limit', '100');
        await inPage(win, click, 'save-config-btn');
        const { bounds, page } = await fitted(win, (seen) => !seen.settingsOpen);
        assert.strictEqual(page.walletError, '');
        assert.strictEqual(page.saveError, '');
        assert.strictEqual(page.status, t('status.IDLE'), 'the old problem is gone with the new address');
        assert.strictEqual(page.detail, t('detail.idle'));
        const { config } = readJson(configFile);
        assert.strictEqual(config.walletAddress, WALLET);
        assert.strictEqual(config.cpuLimit, 100);
        // The window hangs on its lower edge. Its height is not compared with
        // the first one: the line of text is another one now, and how many
        // lines that takes depends on the fonts of the computer.
        assert.ok(close(bounds.x, home.x) && close(bounds.y + bounds.height, home.y + home.height),
            `it was at ${JSON.stringify(home)} and is now at ${JSON.stringify(bounds)}`);
        assert.ok(bounds.height < panel.height, `it is still ${bounds.height} px tall`);
    });

    await step('mining starts and the pool accepts a share', async () => {
        await inPage(win, click, 'toggle-mining-btn');
        const page = await waitUntil('the first accepted share', () => look(win), (seen) => countsOf(seen)[0] >= 1, SHARE_TIMEOUT_MS);
        assert.strictEqual(page.button, t('ui.stop'));
        assert.strictEqual(countsOf(page)[1], 0, 'a share was rejected');
        return page.counts;
    });

    await step('the pool drops the line; mining comes back by itself', async () => {
        const lost = new RegExp(t('detail.reconnecting', { seconds: '@' }).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('@', '\\d+'));
        const waiting = await waitUntil('the lost connection to be reported', () => look(win), (seen) => lost.test(seen.detail));
        assert.strictEqual(waiting.hashrate, formatHashrate(0), 'a speed is shown while nothing is hashed');
        assert.strictEqual(waiting.status, t('status.CONNECTING'));
        await shot(win, '4-connection-lost');
        const page = await waitUntil('mining to resume and a second share', () => look(win),
            (seen) => countsOf(seen)[0] >= 2 && seen.hashrate !== formatHashrate(0) && !lost.test(seen.detail), SHARE_TIMEOUT_MS);
        assert.strictEqual(countsOf(page)[1], 0, 'a share was rejected');
        // The mining line is the longest status text; where it needs a second
        // line, the window grows for it (fitted() checks that nothing is squeezed).
        await fitted(win, (seen) => countsOf(seen)[0] >= 2 && !lost.test(seen.detail));
        await shot(win, '5-mining');
        return `${waiting.detail} -> ${page.counts}, ${page.hashrate}`;
    });

    await step('Stop ends mining and clears the speed', async () => {
        await inPage(win, click, 'toggle-mining-btn');
        const page = await waitUntil('the idle state', () => look(win), (seen) => seen.status === t('status.IDLE') && seen.button === t('ui.start'));
        assert.strictEqual(page.hashrate, formatHashrate(0));
        assert.strictEqual(page.detail, t('detail.idle'));
        assert.ok(countsOf(page)[0] >= 2, 'the share totals are kept');
        await shot(win, '6-stopped');
    });

    await step('the language changes as soon as it is saved', async () => {
        const other = lang === 'zh-TW' ? 'en' : 'zh-TW';
        const inOther = createTranslator(other);
        await inPage(win, click, 'settings-btn');
        await fitted(win, (seen) => seen.settingsOpen);
        await shot(win, '7-settings');
        await inPage(win, type, 'language', other);
        await inPage(win, click, 'save-config-btn');
        const { page } = await fitted(win, (seen) => !seen.settingsOpen && seen.lang === other);
        assert.strictEqual(page.button, inOther('ui.start'));
        assert.strictEqual(page.status, inOther('status.IDLE'));
        assert.strictEqual(page.detail, inOther('detail.idle'));
        assert.strictEqual(readJson(configFile).config.language, other);
        await shot(win, '8-other-language');
        return `${lang} -> ${other}`;
    });

    await step('content taller than the screen scrolls instead of being cut off', async () => {
        const area = workAreaOf(win.getBounds());
        const room = roomOf(win.getBounds());
        await inPage(win, click, 'settings-btn');
        const before = await fitted(win, (seen) => seen.settingsOpen);
        await inPage(win, stretch, area.height);
        const tall = await fitted(win, (seen) => seen.contentHeight > area.height && seen.scrolls);
        assert.ok(close(tall.bounds.height, room), `the window is ${tall.bounds.height} px tall where ${room} px is the most (a ${area.height} px screen)`);
        assertInside(tall.bounds, area);
        assert.strictEqual(tall.page.scrollbar, true, 'the content scrolls, but no bar shows it');
        assert.ok(close(tall.page.textWidth, before.page.textWidth),
            `the bar makes the text jump: ${before.page.textWidth} px wide without it, ${tall.page.textWidth} px with it`);
        const end = await inPage(win, scrollToEnd);
        assert.ok(end.scrolled > 0, 'the content did not scroll');
        assert.ok(end.saveBottom <= end.viewport, `after scrolling, the Save button ends at ${end.saveBottom} px in a ${end.viewport} px window`);
        await shot(win, '9-taller-than-the-screen');
        await inPage(win, unstretch);
        // As before: on a low screen the settings alone are too tall, and the bar stays.
        const after = await fitted(win, (seen) => seen.settingsOpen && seen.scrolls === before.page.scrolls);
        assert.ok(close(after.bounds.height, before.bounds.height), `it was ${before.bounds.height} px tall and is now ${after.bounds.height} px`);
        await inPage(win, click, 'settings-btn');
        await fitted(win, (seen) => !seen.settingsOpen);
        return `${tall.page.contentHeight} px of content in a ${tall.bounds.height} px window`;
    });

    await step('hiding and closing keep the app running; it comes back in place', async () => {
        const before = win.getBounds();
        await inPage(win, click, 'hide-btn');
        await waitUntil('the window to hide', () => win.isVisible(), (visible) => visible === false);
        app.emit('activate'); // a click on the Dock icon; the tray icon calls the same show()
        await waitUntil('the window to come back', () => win.isVisible(), Boolean);
        assert.deepStrictEqual(win.getBounds(), before);
        win.close(); // Alt+F4
        await waitUntil('the window to hide again', () => win.isDestroyed() || win.isVisible(), (state) => state === false || win.isDestroyed());
        assert.strictEqual(win.isDestroyed(), false, 'closing the window ended it');
        app.emit('second-instance', {}, [], ''); // the user starts the app a second time
        await waitUntil('the window to come back', () => win.isVisible(), Boolean);
        assert.deepStrictEqual(win.getBounds(), before);
    });

    await step('a moved window is remembered and grows from where it was put', async () => {
        const area = workAreaOf(win.getBounds());
        const x = area.x + 60;
        const y = area.y + 60;
        win.setPosition(x, y);
        await waitUntil('the new position to be written', () => (fs.existsSync(stateFile) ? readJson(stateFile).window : null),
            (saved) => !!saved && saved.x === x && saved.y === y);
        assert.strictEqual(readJson(stateFile).window.anchor, 'top');
        await inPage(win, click, 'settings-btn');
        const open = await fitted(win, (seen) => seen.settingsOpen);
        assertInside(open.bounds, area);
        // With room below it, the window grows downwards. On a low screen it
        // has to move up instead, to stay on the screen.
        if (y + open.page.contentHeight <= area.y + area.height) {
            assert.ok(close(open.bounds.x, x) && close(open.bounds.y, y), `the top edge moved: ${JSON.stringify(open.bounds)}`);
        }
        await shot(win, '10-settings-other-language');
        await inPage(win, click, 'settings-btn');
        const shut = await fitted(win, (seen) => !seen.settingsOpen);
        assert.ok(close(shut.bounds.x, x) && close(shut.bounds.y, y), `it did not return: ${JSON.stringify(shut.bounds)}`);
        assert.ok(readJson(stateFile).shares.accepted >= 2, 'the share totals are on disk');
    });
}

async function main() {
    await app.whenReady();
    const win = await waitUntil('the status window to be created', () => BrowserWindow.getAllWindows()[0], Boolean);
    await scenario(win);
}

setTimeout(() => finish(new Error(`The run did not finish within ${RUN_TIMEOUT_MS} ms`)), RUN_TIMEOUT_MS).unref();
main().then(() => finish(null), finish);
