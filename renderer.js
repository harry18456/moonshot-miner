// Renderer: copies the view model from the main process into the page and
// sends the user's actions back. It keeps no mining state of its own; the main
// process is the single source of truth (see lib/view-model.js).

const byId = (id) => document.getElementById(id);

const body = document.body;
const container = byId('container');
const statusText = byId('status-text');
const hashrateText = byId('hashrate');
const detailText = byId('detail');
const shareCounts = byId('share-counts');
const shareLast = byId('share-last');
const toggleBtn = byId('toggle-mining-btn');
const settingsBtn = byId('settings-btn');
const hideBtn = byId('hide-btn');
const settingsPanel = byId('settings-panel');
const walletInput = byId('wallet-address');
const walletError = byId('wallet-error');
const cpuLimitInput = byId('cpu-limit');
const cpuLimitLabel = byId('cpu-limit-label');
const minimalCheckbox = byId('minimal-mode');
const autoStartCheckbox = byId('auto-start');
const openAtLoginCheckbox = byId('open-at-login');
const notifySharesCheckbox = byId('notify-shares');
const languageSelect = byId('language');
const saveBtn = byId('save-config-btn');
const saveError = byId('save-error');
const openLogsBtn = byId('open-logs-btn');
const quitBtn = byId('quit-btn');
const versionText = byId('app-version');

const SAVED_FEEDBACK_MS = 900;
// The window follows its content a moment late. Content that still does not
// fit after this time is taller than the screen.
const SCROLL_SETTLE_MS = 250;
// Screen pixels are whole, so a window can be a little short of its content
// without anything being cut off (styles.css keeps the same spare pixels).
const SCROLL_SLACK_PX = 2;

let strings = {};
let savedConfig = null;
let appVersion = '';
let isRunning = false;
// Time stamp of the wallet problem the settings panel was last opened for.
let shownWalletErrorAt = 0;
let lastReportedHeight = 0;
let scrollbarTimer = null;
let saving = false;

function text(key, fallback = '') {
    return Object.prototype.hasOwnProperty.call(strings, key) ? strings[key] : fallback;
}

function setTone(element, tone) {
    for (const name of [...element.classList]) {
        if (name.startsWith('tone-')) element.classList.remove(name);
    }
    element.classList.add(`tone-${tone}`);
}

function showError(element, message) {
    element.textContent = message || '';
    element.hidden = !message;
}

function describe(error) {
    return error && error.message ? error.message : String(error);
}

// --- Window size: the window is exactly as tall as its content ---

// Shows the scrollbar only while the content is taller than the window can
// get. Scrolling itself always works; this is about the visible bar.
function updateScrollbar() {
    scrollbarTimer = null;
    container.classList.toggle('scrolls', container.scrollHeight - container.clientHeight > SCROLL_SLACK_PX);
}

// Decided once things have settled: right after the content grows, the window
// is still too short, and a bar that came up for that moment would make the
// text jump.
function scheduleScrollbarCheck() {
    if (scrollbarTimer) clearTimeout(scrollbarTimer);
    scrollbarTimer = setTimeout(updateScrollbar, SCROLL_SETTLE_MS);
}

function reportSize() {
    scheduleScrollbarCheck();
    const height = Math.ceil(container.scrollHeight);
    if (!height || height === lastReportedHeight) return;
    lastReportedHeight = height;
    window.api.resize(height);
}

// --- Text ---

function updateCpuLabel() {
    cpuLimitLabel.textContent = text('ui.cpu.label', 'CPU usage: {percent}%').replace('{percent}', cpuLimitInput.value);
}

function applyStrings(next, locale) {
    strings = next || {};
    if (locale) document.documentElement.lang = locale;
    for (const element of document.querySelectorAll('[data-i18n]')) {
        element.textContent = text(element.dataset.i18n, element.textContent);
    }
    for (const element of document.querySelectorAll('[data-i18n-label]')) {
        const label = text(element.dataset.i18nLabel, element.getAttribute('aria-label') || '');
        element.setAttribute('aria-label', label);
        element.title = label;
    }
    for (const element of document.querySelectorAll('[data-i18n-placeholder]')) {
        element.placeholder = text(element.dataset.i18nPlaceholder, element.placeholder);
    }
    versionText.textContent = text('ui.version', 'v{version}').replace('{version}', appVersion);
    updateCpuLabel();
}

// --- Settings form ---

function fillForm(config) {
    walletInput.value = config.walletAddress || '';
    cpuLimitInput.value = String(config.cpuLimit);
    minimalCheckbox.checked = !!config.minimalMode;
    autoStartCheckbox.checked = !!config.autoStart;
    openAtLoginCheckbox.checked = !!config.openAtLogin;
    notifySharesCheckbox.checked = !!config.notifyShares;
    languageSelect.value = config.language || 'auto';
    updateCpuLabel();
}

function readForm() {
    return {
        walletAddress: walletInput.value.trim(),
        cpuLimit: Number(cpuLimitInput.value),
        minimalMode: minimalCheckbox.checked,
        autoStart: autoStartCheckbox.checked,
        openAtLogin: openAtLoginCheckbox.checked,
        notifyShares: notifySharesCheckbox.checked,
        language: languageSelect.value,
    };
}

function formIsDirty() {
    if (!savedConfig) return false;
    const form = readForm();
    return Object.keys(form).some((key) => form[key] !== savedConfig[key]);
}

function setWalletError(message) {
    showError(walletError, message);
    if (message) walletInput.setAttribute('aria-invalid', 'true');
    else walletInput.removeAttribute('aria-invalid');
}

function setSettingsOpen(open) {
    if (open && settingsPanel.hidden && savedConfig) {
        // Opening always starts from what is saved, never from abandoned edits.
        fillForm(savedConfig);
        showError(saveError, '');
        setWalletError('');
    }
    settingsPanel.hidden = !open;
    settingsBtn.setAttribute('aria-expanded', String(open));
    reportSize();
}

function applyConfig(config) {
    savedConfig = config;
    body.classList.toggle('minimal', !!config.minimalMode);
    fillForm(config);
}

// Returns true when the settings were accepted (possibly with a warning,
// which is then on screen).
async function saveSettings() {
    if (saving) return false;
    saving = true;
    saveBtn.disabled = true;
    showError(saveError, '');
    try {
        const result = await window.api.saveConfig(readForm());
        if (!result || !result.ok) {
            const problem = (result && result.errors) || {};
            setWalletError(problem.walletAddress || '');
            if (problem.walletAddress) walletInput.focus();
            else showError(saveError, text('ui.saveFailed', 'The settings could not be saved.'));
            return false;
        }
        setWalletError('');
        applyStrings(result.strings, result.locale);
        applyConfig(result.config);
        showError(saveError, result.warning || '');
        return true;
    } catch (error) {
        showError(saveError, describe(error));
        return false;
    } finally {
        saving = false;
        saveBtn.disabled = false;
        reportSize();
    }
}

// --- View model from the main process ---

function applyView(view) {
    if (!view) return;
    isRunning = !!view.running;

    statusText.textContent = view.pill.text;
    setTone(statusText, view.pill.tone);
    statusText.classList.toggle('pulse', !!view.pill.pulse);

    hashrateText.textContent = view.hashrate;
    detailText.textContent = view.detail.text;
    setTone(detailText, view.detail.tone);
    shareCounts.textContent = view.shares.counts;
    shareLast.textContent = view.shares.last;

    toggleBtn.textContent = view.button.text;
    toggleBtn.classList.toggle('active', !!view.button.active);

    // A wallet problem opens the settings on the address field: once for each
    // time it happens, not again on every later update that still carries it.
    if (view.walletError && view.errorAt !== shownWalletErrorAt) {
        shownWalletErrorAt = view.errorAt;
        setSettingsOpen(true);
        setWalletError(view.walletError);
        walletInput.focus();
    }
    reportSize();
}

// A failed request to the main process must not vanish as an unhandled
// rejection: say it where the user is looking.
function guarded(action) {
    return async (event) => {
        try {
            await action(event);
        } catch (error) {
            detailText.textContent = describe(error);
            setTone(detailText, 'error');
            reportSize();
        }
    };
}

// --- Events ---

settingsBtn.addEventListener('click', () => {
    setSettingsOpen(settingsPanel.hidden);
});

hideBtn.addEventListener('click', () => {
    window.api.hideWindow();
});

cpuLimitInput.addEventListener('input', updateCpuLabel);

walletInput.addEventListener('input', () => {
    setWalletError('');
    reportSize();
});

settingsPanel.addEventListener('submit', guarded(async (event) => {
    event.preventDefault();
    const saved = await saveSettings();
    // A warning stays on screen: the panel is not closed over it.
    if (!saved || !saveError.hidden) return;
    // Show that it worked before the panel closes.
    saveBtn.textContent = text('ui.saved', 'Saved');
    setTimeout(() => {
        saveBtn.textContent = text('ui.save', 'Save and apply');
        // What came up meanwhile stays on screen: a problem with the address,
        // a warning, or what the user has typed since.
        if (walletError.hidden && saveError.hidden && !formIsDirty()) setSettingsOpen(false);
    }, SAVED_FEEDBACK_MS);
}));

toggleBtn.addEventListener('click', guarded(async () => {
    if (isRunning) {
        await window.api.stopMiner();
        return;
    }
    // Mining always uses what is saved, so pending edits are saved first.
    if (!settingsPanel.hidden && formIsDirty()) {
        const saved = await saveSettings();
        if (!saved) return;
    }
    const result = await window.api.startMiner();
    if (result && result.ok && saveError.hidden) setSettingsOpen(false);
}));

openLogsBtn.addEventListener('click', guarded(async () => {
    const problem = await window.api.openLogs();
    showError(saveError, problem || '');
    reportSize();
}));

quitBtn.addEventListener('click', () => {
    window.api.quit();
});

document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !settingsPanel.hidden) setSettingsOpen(false);
});

window.api.onView(applyView);
window.addEventListener('resize', scheduleScrollbarCheck);

document.addEventListener('DOMContentLoaded', async () => {
    try {
        const boot = await window.api.bootstrap();
        appVersion = boot.version || '';
        applyStrings(boot.strings, boot.locale);
        applyConfig(boot.config);
        applyView(boot.view);
    } catch (error) {
        detailText.textContent = `Could not load the app state: ${describe(error)}`;
        setTone(detailText, 'error');
    }
    // Text can wrap onto more lines at any time; keep the window fitted.
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => reportSize()).observe(container);
    reportSize();
});
