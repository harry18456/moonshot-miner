// The real renderer.js against a DOM built from the real index.html, fed with
// real view models from lib/view-model.js. Only window.api (the preload bridge)
// is a stand-in.
const assert = require('assert');
const { loadRenderer } = require('./dom-stub');
const { DEFAULT_CONFIG } = require('../lib/config-validation');
const { INITIAL_STATE, applyWorkerMessage } = require('../lib/miner-controller');
const { buildView } = require('../lib/view-model');
const { createTranslator, uiStrings } = require('../lib/i18n');

const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const NOW = 1700000000000;
const BASE_HEIGHT = 195;
const PANEL_HEIGHT = 497;
// How long the page waits for the window to follow its content before it
// decides that the content is taller than the screen.
const SCROLL_SETTLE_MS = 250;
// How long "Saved" stays on the button before the settings close.
const SAVED_FEEDBACK_MS = 900;

function viewOf(state, config, locale = 'en') {
    return buildView({ state, config, t: createTranslator(locale), locale, now: NOW });
}

function miningState() {
    return [
        { type: 'state', state: 'connecting' },
        { type: 'state', state: 'mining', difficulty: 1 },
        { type: 'hashrate', hashrate: 27100 },
    ].reduce((state, message) => applyWorkerMessage(state, message, NOW), { ...INITIAL_STATE, running: true });
}

function errorState(code, at = NOW) {
    return { ...INITIAL_STATE, phase: 'ERROR', error: { code, message: '', percent: null, at } };
}

/**
 * A page that has finished loading. `api` records every call the page makes
 * and answers with what the test put in `answers`.
 */
async function openPage({ config = { ...DEFAULT_CONFIG, walletAddress: WALLET }, locale = 'en', state = INITIAL_STATE, boot } = {}) {
    const calls = [];
    const answers = {
        save: (form) => ({ ok: true, config: form, strings: uiStrings(locale), locale, warning: '' }),
        start: () => ({ ok: true }),
        logs: () => '',
    };
    let pushView = null;
    const record = (name, value) => { calls.push([name, value]); };
    const api = {
        bootstrap: async () => {
            if (boot) return boot();
            return { config, view: viewOf(state, config, locale), strings: uiStrings(locale), locale, version: '9.9.9' };
        },
        // Copied as IPC would copy it: catches values that cannot cross the
        // bridge, and gives the test plain objects from its own realm.
        saveConfig: async (form) => {
            const sent = structuredClone(form);
            record('saveConfig', sent);
            return answers.save(sent);
        },
        startMiner: async () => { record('startMiner'); return answers.start(); },
        stopMiner: async () => { record('stopMiner'); return { ok: true }; },
        openLogs: async () => { record('openLogs'); return answers.logs(); },
        resize: (height) => record('resize', height),
        hideWindow: () => record('hideWindow'),
        quit: () => record('quit'),
        onView: (callback) => { pushView = callback; },
    };
    const page = loadRenderer(api);
    const el = (id) => {
        const element = page.document.getElementById(id);
        assert.ok(element, `index.html has no element with id "${id}"`);
        return element;
    };
    // Stand-in for layout: the content is taller while the settings are open.
    // `layout.viewport` is the height of the window; null means that the window
    // has taken the height of its content, as it does on a big enough screen.
    const layout = { viewport: null, extra: 0 };
    const contentHeight = () => BASE_HEIGHT + layout.extra + (el('settings-panel').hidden ? 0 : PANEL_HEIGHT);
    Object.defineProperty(el('container'), 'scrollHeight', { get: contentHeight });
    Object.defineProperty(el('container'), 'clientHeight', {
        get: () => (layout.viewport === null ? contentHeight() : Math.min(layout.viewport, contentHeight())),
    });
    await page.start();
    return {
        ...page, el, calls, answers, layout,
        /** The timers with this delay that are still running. */
        waiting: (delay) => page.timers.filter((timer) => timer.delay === delay),
        /** Let the timers with this delay run out. Returns how many there were. */
        elapse(delay) {
            const due = page.timers.filter((timer) => timer.delay === delay);
            for (const timer of due) {
                page.timers.splice(page.timers.indexOf(timer), 1);
                timer.callback();
            }
            return due.length;
        },
        push: (view) => pushView(view),
        named: (name) => calls.filter(([call]) => call === name).map(([, value]) => value),
        last: (name) => calls.filter(([call]) => call === name).map(([, value]) => value).at(-1),
    };
}

async function testBootShowsLanguageSettingsAndState() {
    const config = { ...DEFAULT_CONFIG, walletAddress: WALLET, cpuLimit: 9, autoStart: true, language: 'zh-TW' };
    const page = await openPage({ config, locale: 'zh-TW' });
    const { el } = page;

    assert.strictEqual(page.document.documentElement.lang, 'zh-TW');
    assert.strictEqual(el('save-config-btn').textContent, '儲存並套用');
    assert.strictEqual(el('settings-btn').getAttribute('aria-label'), '設定');
    assert.strictEqual(el('settings-btn').title, '設定');
    assert.strictEqual(el('wallet-address').placeholder, 'bc1q...、1... 或 3...');
    assert.strictEqual(el('cpu-limit-label').textContent, 'CPU 使用量：1 個核心的 9%');
    assert.strictEqual(el('app-version').textContent, '版本 9.9.9');

    assert.strictEqual(el('wallet-address').value, WALLET);
    assert.strictEqual(el('cpu-limit').value, '9');
    assert.strictEqual(el('auto-start').checked, true);
    assert.strictEqual(el('minimal-mode').checked, false);
    assert.strictEqual(el('notify-shares').checked, true);
    assert.strictEqual(el('language').value, 'zh-TW');

    assert.strictEqual(el('status-text').textContent, '未啟動');
    assert.ok(el('status-text').classList.contains('tone-idle'));
    assert.strictEqual(el('hashrate').textContent, '0 H/s');
    assert.strictEqual(el('detail').textContent, '目前沒有在挖礦。');
    assert.strictEqual(el('toggle-mining-btn').textContent, '開始挖礦');
    assert.strictEqual(el('share-counts').textContent, '已接受 0 · 被拒絕 0');

    // The window is fitted to the content, and the settings start closed.
    assert.strictEqual(el('settings-panel').hidden, true);
    assert.deepStrictEqual(page.named('resize'), [BASE_HEIGHT]);
    assert.strictEqual(page.document.body.classList.contains('minimal'), false);
    assert.strictEqual(page.observers.length, 1, 'later text wrapping is watched');

    const minimal = await openPage({ config: { ...config, minimalMode: true } });
    assert.strictEqual(minimal.document.body.classList.contains('minimal'), true);
}

async function testViewUpdatesReplaceTheWholeStatus() {
    const config = { ...DEFAULT_CONFIG, walletAddress: WALLET };
    const page = await openPage({ config });
    const { el } = page;

    page.push(viewOf(miningState(), config));
    assert.strictEqual(el('status-text').textContent, 'Mining');
    assert.ok(el('status-text').classList.contains('tone-ok'));
    assert.ok(el('status-text').classList.contains('pulse'));
    // The tone of the previous state must not linger next to the new one.
    assert.strictEqual(el('status-text').classList.contains('tone-idle'), false);
    assert.strictEqual(el('hashrate').textContent, '27.1 kH/s');
    assert.ok(el('detail').textContent.startsWith('Mining at difficulty 1.'));
    assert.strictEqual(el('toggle-mining-btn').textContent, 'Stop');
    assert.ok(el('toggle-mining-btn').classList.contains('active'));

    // Regression: the speed used to stay on screen after the miner stopped.
    page.push(viewOf(INITIAL_STATE, config));
    assert.strictEqual(el('hashrate').textContent, '0 H/s');
    assert.strictEqual(el('status-text').textContent, 'Idle');
    assert.strictEqual(el('status-text').classList.contains('pulse'), false);
    assert.strictEqual(el('toggle-mining-btn').textContent, 'Start mining');
    assert.strictEqual(el('toggle-mining-btn').classList.contains('active'), false);

    const offline = applyWorkerMessage(
        applyWorkerMessage({ ...INITIAL_STATE, running: true }, { type: 'error', code: 'SOCKET', message: 'getaddrinfo ENOTFOUND' }, NOW),
        { type: 'state', state: 'disconnected', retryInMs: 5000 }, NOW);
    page.push(viewOf(offline, config));
    // Regression: the reason for a failed connection was only in a tooltip.
    assert.strictEqual(el('detail').textContent,
        'Network problem: getaddrinfo ENOTFOUND. Connection lost. Trying again in 5 s.');
    assert.ok(el('detail').classList.contains('tone-warn'));
    assert.ok(el('status-text').classList.contains('tone-busy'));

    page.push(undefined); // a malformed push is ignored
    assert.strictEqual(el('status-text').textContent, 'Connecting');
}

async function testSettingsOpenFromWhatIsSaved() {
    const page = await openPage();
    const { el } = page;

    await el('settings-btn').dispatch('click');
    assert.strictEqual(el('settings-panel').hidden, false);
    assert.strictEqual(el('settings-btn').getAttribute('aria-expanded'), 'true');
    assert.strictEqual(page.last('resize'), BASE_HEIGHT + PANEL_HEIGHT);

    // Edits that were never saved do not survive closing the panel.
    el('wallet-address').value = 'abandoned';
    el('cpu-limit').value = '77';
    await el('settings-btn').dispatch('click');
    assert.strictEqual(el('settings-panel').hidden, true);
    assert.strictEqual(el('settings-btn').getAttribute('aria-expanded'), 'false');
    assert.strictEqual(page.last('resize'), BASE_HEIGHT);
    await el('settings-btn').dispatch('click');
    assert.strictEqual(el('wallet-address').value, WALLET);
    assert.strictEqual(el('cpu-limit').value, '50');

    await page.document.dispatch('keydown', { key: 'a' });
    assert.strictEqual(el('settings-panel').hidden, false);
    await page.document.dispatch('keydown', { key: 'Escape' });
    assert.strictEqual(el('settings-panel').hidden, true);
    assert.deepStrictEqual(page.named('saveConfig'), [], 'opening and closing saves nothing');
}

async function testSaveSendsTheFormAndConfirms() {
    const page = await openPage({ config: { ...DEFAULT_CONFIG } });
    const { el } = page;
    await el('settings-btn').dispatch('click');

    el('wallet-address').value = `  ${WALLET}  `;
    el('cpu-limit').value = '80';
    await el('cpu-limit').dispatch('input');
    assert.strictEqual(el('cpu-limit-label').textContent, 'CPU usage: 80% of one core');
    el('minimal-mode').checked = true;
    el('open-at-login').checked = true;
    el('notify-shares').checked = false;
    el('language').value = 'zh-TW';
    // The main process answers in the language that was just chosen.
    page.answers.save = (form) => ({ ok: true, config: form, strings: uiStrings('zh-TW'), locale: 'zh-TW', warning: '' });

    let prevented = false;
    await el('settings-panel').dispatch('submit', { preventDefault: () => { prevented = true; } });
    assert.ok(prevented, 'the form must not navigate the page');
    assert.deepStrictEqual(page.named('saveConfig'), [{
        walletAddress: WALLET, cpuLimit: 80, minimalMode: true, autoStart: false,
        openAtLogin: true, notifyShares: false, language: 'zh-TW',
    }]);

    // Feedback first, then the panel closes by itself.
    assert.strictEqual(el('save-config-btn').textContent, '已儲存');
    assert.strictEqual(el('save-config-btn').disabled, false);
    assert.strictEqual(el('settings-panel').hidden, false);
    assert.strictEqual(page.document.documentElement.lang, 'zh-TW');
    assert.strictEqual(page.document.body.classList.contains('minimal'), true);
    assert.strictEqual(page.elapse(SAVED_FEEDBACK_MS), 1);
    assert.strictEqual(el('save-config-btn').textContent, '儲存並套用');
    assert.strictEqual(el('settings-panel').hidden, true);

    // What was saved is now what the form opens with.
    await el('settings-btn').dispatch('click');
    assert.strictEqual(el('wallet-address').value, WALLET);
    assert.strictEqual(el('cpu-limit').value, '80');
}

// "Saved" closes the panel after a moment. What came up in that moment must
// not be closed away with it.
async function testSavedFeedbackNeverClosesOverSomethingNew() {
    const config = { ...DEFAULT_CONFIG, walletAddress: WALLET };
    const saved = async () => {
        const page = await openPage({ config });
        await page.el('settings-btn').dispatch('click');
        await page.el('settings-panel').dispatch('submit', { preventDefault() {} });
        assert.strictEqual(page.waiting(SAVED_FEEDBACK_MS).length, 1, 'premise: the panel is about to close');
        return page;
    };

    // The miner finds the address that was just saved unusable after all.
    const refused = await saved();
    refused.push(viewOf(errorState('INVALID_WALLET', NOW + 500), config));
    refused.elapse(SAVED_FEEDBACK_MS);
    assert.strictEqual(refused.el('settings-panel').hidden, false, 'the reason stays where it is shown');
    assert.strictEqual(refused.el('wallet-error').hidden, false);
    assert.strictEqual(refused.el('save-config-btn').textContent, uiStrings('en')['ui.save'], 'the button is itself again');

    // The log folder cannot be opened.
    const warned = await saved();
    warned.answers.logs = () => 'The log folder could not be opened.';
    await warned.el('open-logs-btn').dispatch('click');
    warned.elapse(SAVED_FEEDBACK_MS);
    assert.strictEqual(warned.el('settings-panel').hidden, false);
    assert.strictEqual(warned.el('save-error').textContent, 'The log folder could not be opened.');

    // The user goes on editing.
    const editing = await saved();
    editing.el('cpu-limit').value = '70';
    editing.elapse(SAVED_FEEDBACK_MS);
    assert.strictEqual(editing.el('settings-panel').hidden, false, 'an edit is not thrown away');
    assert.strictEqual(editing.el('cpu-limit').value, '70');
}

async function testRejectedAddressStaysInThePanel() {
    const page = await openPage({ config: { ...DEFAULT_CONFIG } });
    const { el } = page;
    await el('settings-btn').dispatch('click');
    el('wallet-address').value = 'not-an-address';
    page.answers.save = () => ({ ok: false, errors: { walletAddress: 'This is not a valid Bitcoin address.' } });

    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('wallet-error').textContent, 'This is not a valid Bitcoin address.');
    assert.strictEqual(el('wallet-error').hidden, false);
    assert.strictEqual(el('wallet-address').getAttribute('aria-invalid'), 'true');
    assert.strictEqual(page.document.activeElement, el('wallet-address'));
    assert.strictEqual(el('settings-panel').hidden, false);
    assert.strictEqual(el('wallet-address').value, 'not-an-address', 'the text to correct is kept');
    assert.strictEqual(page.waiting(SAVED_FEEDBACK_MS).length, 0, 'no "Saved" feedback for a refused save');
    assert.strictEqual(el('save-config-btn').disabled, false);

    // Typing takes the complaint away at once.
    await el('wallet-address').dispatch('input');
    assert.strictEqual(el('wallet-error').hidden, true);
    assert.strictEqual(el('wallet-address').getAttribute('aria-invalid'), null);

    // A refusal without a reason still says something.
    page.answers.save = () => ({ ok: false });
    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('save-error').textContent, 'The settings could not be saved.');
    assert.strictEqual(el('settings-panel').hidden, false);
}

async function testWarningsAndTransportFailuresAreShown() {
    const page = await openPage();
    const { el } = page;
    await el('settings-btn').dispatch('click');

    page.answers.save = (form) => ({
        ok: true, config: form, strings: uiStrings('en'), locale: 'en', warning: 'The settings could not be written to disk.',
    });
    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('save-error').textContent, 'The settings could not be written to disk.');
    assert.strictEqual(el('save-error').hidden, false);
    assert.strictEqual(page.waiting(SAVED_FEEDBACK_MS).length, 0, 'the panel is not closed over a warning');
    assert.strictEqual(el('settings-panel').hidden, false);

    page.answers.save = () => { throw new Error('channel closed'); };
    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('save-error').textContent, 'channel closed');
    assert.strictEqual(el('save-config-btn').disabled, false, 'the button works again after a failure');

    // A successful save clears the old message.
    page.answers.save = (form) => ({ ok: true, config: form, strings: uiStrings('en'), locale: 'en', warning: '' });
    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('save-error').hidden, true);
    assert.strictEqual(page.waiting(SAVED_FEEDBACK_MS).length, 1);
}

async function testASecondSaveWaitsForTheFirst() {
    const page = await openPage();
    const { el } = page;
    await el('settings-btn').dispatch('click');
    let release;
    page.answers.save = (form) => new Promise((resolve) => {
        release = () => resolve({ ok: true, config: form, strings: uiStrings('en'), locale: 'en', warning: '' });
    });
    const first = el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(el('save-config-btn').disabled, true);
    await el('settings-panel').dispatch('submit', { preventDefault() {} });
    assert.strictEqual(page.named('saveConfig').length, 1, 'a double click sends one save');
    release();
    await first;
    assert.strictEqual(el('save-config-btn').disabled, false);
}

async function testStartAndStop() {
    const config = { ...DEFAULT_CONFIG, walletAddress: WALLET };
    const page = await openPage({ config });
    const { el } = page;

    await el('toggle-mining-btn').dispatch('click');
    assert.deepStrictEqual(page.calls.filter(([name]) => name !== 'resize'), [['startMiner', undefined]]);

    page.push(viewOf(miningState(), config));
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(page.named('stopMiner').length, 1);
    assert.strictEqual(page.named('startMiner').length, 1, 'a running miner is stopped, not started again');

    // A request that fails is reported where the user is looking.
    page.push(viewOf(INITIAL_STATE, config));
    page.answers.start = () => { throw new Error('main process gone'); };
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(el('detail').textContent, 'main process gone');
    assert.ok(el('detail').classList.contains('tone-error'));
}

// Regression: Start checked the text box while the miner used the saved value.
async function testStartSavesPendingEditsFirst() {
    const page = await openPage({ config: { ...DEFAULT_CONFIG } });
    const { el } = page;
    await el('settings-btn').dispatch('click');
    el('wallet-address').value = WALLET;

    await el('toggle-mining-btn').dispatch('click');
    const order = page.calls.filter(([name]) => name !== 'resize').map(([name]) => name);
    assert.deepStrictEqual(order, ['saveConfig', 'startMiner']);
    assert.strictEqual(page.last('saveConfig').walletAddress, WALLET);
    assert.strictEqual(el('settings-panel').hidden, true, 'the panel closes once mining has started');

    // Nothing changed since the save: Start does not save again.
    await el('settings-btn').dispatch('click');
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(page.named('saveConfig').length, 1);
    assert.strictEqual(page.named('startMiner').length, 2);

    // A refused save means mining does not start on the old settings.
    await el('settings-btn').dispatch('click');
    el('wallet-address').value = 'typo';
    page.answers.save = () => ({ ok: false, errors: { walletAddress: 'invalid' } });
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(page.named('startMiner').length, 2);
    assert.strictEqual(el('settings-panel').hidden, false);

    // A start that fails leaves the panel open for the correction.
    el('wallet-address').value = WALLET;
    page.answers.save = (form) => ({ ok: true, config: form, strings: uiStrings('en'), locale: 'en', warning: '' });
    page.answers.start = () => ({ ok: false, error: 'NO_WALLET' });
    await el('settings-btn').dispatch('click');
    await el('settings-btn').dispatch('click');
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(el('settings-panel').hidden, false);
}

async function testWalletProblemOpensTheSettingsOncePerOccurrence() {
    const config = { ...DEFAULT_CONFIG };
    const page = await openPage({ config });
    const { el } = page;

    page.push(viewOf(errorState('NO_WALLET', NOW), config));
    assert.strictEqual(el('settings-panel').hidden, false);
    assert.strictEqual(el('wallet-error').textContent, 'Enter your Bitcoin address first.');
    assert.strictEqual(el('wallet-address').getAttribute('aria-invalid'), 'true');
    assert.strictEqual(page.document.activeElement, el('wallet-address'));
    assert.strictEqual(el('status-text').textContent, 'Error');
    assert.ok(el('detail').classList.contains('tone-error'));

    // The same problem arriving again (any later update) leaves a closed panel closed.
    await el('settings-btn').dispatch('click');
    page.push(viewOf(errorState('NO_WALLET', NOW), config));
    assert.strictEqual(el('settings-panel').hidden, true);

    // Pressing Start again is a new occurrence: the panel comes back.
    page.push(viewOf(errorState('NO_WALLET', NOW + 4000), config));
    assert.strictEqual(el('settings-panel').hidden, false);
    assert.strictEqual(el('wallet-error').hidden, false);

    // An error that is not about the address does not open anything. A refusal
    // by the pool is one of these: nobody on the network may open the settings.
    await el('settings-btn').dispatch('click');
    page.push(viewOf(errorState('WORKER_START_FAILED', NOW + 9000), config));
    assert.strictEqual(el('settings-panel').hidden, true);
    for (const [code, connection] of [['AUTH_FAILED', 'refused'], ['WORKER_CRASHED', 'restarting']]) {
        const retried = { ...errorState(code, NOW + 9500), running: true, connection, retryAt: NOW + 300000 };
        page.push(viewOf(retried, config));
        assert.strictEqual(el('settings-panel').hidden, true, code);
        assert.strictEqual(el('toggle-mining-btn').textContent, uiStrings('en')['ui.stop'], `${code}: the session goes on`);
    }

    // While the user is typing in the open panel, their text is kept.
    await el('settings-btn').dispatch('click');
    el('wallet-address').value = 'half-typed';
    page.push(viewOf(errorState('INVALID_WALLET', NOW + 12000), config));
    assert.strictEqual(el('wallet-address').value, 'half-typed');
    assert.strictEqual(el('wallet-error').textContent, 'This is not a valid Bitcoin address. Check it for typing mistakes.');
}

async function testSmallControls() {
    const page = await openPage();
    const { el } = page;

    await el('hide-btn').dispatch('click');
    assert.strictEqual(page.named('hideWindow').length, 1);

    await el('settings-btn').dispatch('click');
    await el('open-logs-btn').dispatch('click');
    assert.strictEqual(page.named('openLogs').length, 1);
    assert.strictEqual(el('save-error').hidden, true);
    page.answers.logs = () => 'Failed to open path';
    await el('open-logs-btn').dispatch('click');
    assert.strictEqual(el('save-error').textContent, 'Failed to open path');

    // The way out that needs no tray icon: some desktops show none.
    assert.strictEqual(el('quit-btn').textContent, 'Quit Moonshot Miner');
    assert.strictEqual(page.named('quit').length, 0);
    await el('quit-btn').dispatch('click');
    assert.strictEqual(page.named('quit').length, 1);
    // Inside the form, only the Save button may send it.
    for (const id of ['quit-btn', 'open-logs-btn']) assert.strictEqual(el(id).getAttribute('type'), 'button', id);
    assert.strictEqual(el('save-config-btn').getAttribute('type'), 'submit');
    assert.strictEqual((await openPage({ locale: 'zh-TW' })).el('quit-btn').textContent, '結束 Moonshot Miner');

    // The same height is reported once, however often the layout is checked.
    const before = page.named('resize').length;
    page.observers[0].callback();
    page.observers[0].callback();
    assert.strictEqual(page.named('resize').length, before);
}

// The window follows its content a moment late. A scrollbar that came up in
// that moment would make the text jump every time the settings are opened.
async function testAScrollbarOnlyForContentTallerThanTheScreen() {
    const page = await openPage();
    const { el, layout } = page;
    const scrolls = () => el('container').classList.contains('scrolls');
    assert.strictEqual(page.elapse(SCROLL_SETTLE_MS), 1);
    assert.strictEqual(scrolls(), false);

    // The settings open: for a moment the window is still as short as before.
    layout.viewport = BASE_HEIGHT;
    await el('settings-btn').dispatch('click');
    assert.strictEqual(scrolls(), false, 'no scrollbar while the window is catching up');
    layout.viewport = BASE_HEIGHT + PANEL_HEIGHT;
    page.window.dispatch('resize');
    page.observers[0].callback();
    assert.strictEqual(page.elapse(SCROLL_SETTLE_MS), 1, 'one check after the last change, not one per change');
    assert.strictEqual(scrolls(), false, 'the window has room for all of it');
    await el('settings-btn').dispatch('click');
    page.elapse(SCROLL_SETTLE_MS);

    // A small screen: the window stops at 400 px, the content does not.
    layout.viewport = 400;
    await el('settings-btn').dispatch('click');
    assert.strictEqual(scrolls(), false);
    page.window.dispatch('resize');
    assert.strictEqual(page.elapse(SCROLL_SETTLE_MS), 1);
    assert.strictEqual(scrolls(), true, 'the rest is reached by scrolling, and the bar says so');
    await el('settings-btn').dispatch('click');
    page.elapse(SCROLL_SETTLE_MS);
    assert.strictEqual(scrolls(), false, 'gone again once everything fits');

    // Screen pixels are whole: a window up to two pixels short still counts as fitting.
    for (const [short, expected] of [[1, false], [2, false], [3, true]]) {
        layout.viewport = BASE_HEIGHT;
        layout.extra = short;
        page.window.dispatch('resize');
        page.elapse(SCROLL_SETTLE_MS);
        assert.strictEqual(scrolls(), expected, `${short} px short`);
    }
}

async function testAFailedLoadIsVisible() {
    const page = await openPage({ boot: () => { throw new Error('no handler registered'); } });
    const { el } = page;
    assert.strictEqual(el('detail').textContent, 'Could not load the app state: no handler registered');
    assert.ok(el('detail').classList.contains('tone-error'));
    // The window still gets a size, so it can be shown at all.
    assert.deepStrictEqual(page.named('resize'), [BASE_HEIGHT]);
    // With nothing loaded, Start must not claim unsaved edits or crash.
    await el('settings-btn').dispatch('click');
    await el('toggle-mining-btn').dispatch('click');
    assert.strictEqual(page.named('saveConfig').length, 0);
    assert.strictEqual(page.named('startMiner').length, 1);
}

module.exports = async function run() {
    await testBootShowsLanguageSettingsAndState();
    await testViewUpdatesReplaceTheWholeStatus();
    await testSettingsOpenFromWhatIsSaved();
    await testSaveSendsTheFormAndConfirms();
    await testSavedFeedbackNeverClosesOverSomethingNew();
    await testRejectedAddressStaysInThePanel();
    await testWarningsAndTransportFailuresAreShown();
    await testASecondSaveWaitsForTheFirst();
    await testStartAndStop();
    await testStartSavesPendingEditsFirst();
    await testWalletProblemOpensTheSettingsOncePerOccurrence();
    await testSmallControls();
    await testAScrollbarOnlyForContentTallerThanTheScreen();
    await testAFailedLoadIsVisible();
    process.stdout.write('  renderer: boot, view updates, settings form, save paths, start/stop, wallet problems, scrolling and failures\n');
};
