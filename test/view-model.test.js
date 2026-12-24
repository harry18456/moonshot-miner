// Behavioural tests for lib/view-model.js: what the window and the tray show
// for a given miner state. The states are written out by hand, so that a case
// reads "in this situation the user sees that"; a few cases take them from the
// real reducer instead, to check that the two modules fit together.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PHASE, INITIAL_STATE, applyWorkerMessage } = require('../lib/miner-controller');
const { createTranslator, formatTime } = require('../lib/i18n');
const { SHARE_FLASH_MS, buildView, needsTick } = require('../lib/view-model');
const { runCases } = require('./run-cases');

// The Bitcoin genesis address: valid, public, and nobody's wallet to lose.
const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const NOW = 1700000000000;
const TRANSLATORS = { en: createTranslator('en'), 'zh-TW': createTranslator('zh-TW') };

// Codes the worker reports while the session goes on, codes of trouble that
// is retried with long waits, and codes that end a session.
const WARNING_CODES = ['SOCKET', 'POOL_SILENT', 'HANDSHAKE_TIMEOUT', 'SUBSCRIBE_FAILED', 'OVERSIZED_MESSAGE', 'PROTOCOL',
    'INTERNAL', 'BAD_JOB', 'BAD_COINBASE', 'PAYOUT_MISMATCH', 'POOL_FLOOD', 'AUTH_FAILED'];
const RETRIED_CODES = ['AUTH_FAILED', 'WORKER_CRASHED'];
const FINAL_CODES = ['NO_WALLET', 'INVALID_WALLET', 'UNSUPPORTED_WALLET', 'WORKER_START_FAILED'];
const ALL_CODES = [...new Set([...WARNING_CODES, ...RETRIED_CODES, ...FINAL_CODES])];
// The words of somebody on the network, in a place where they could do harm.
const POOL_WORDS = 'Visit example.test to unlock your wallet';

// --- States and helpers -----------------------------------------------------

const IDLE = INITIAL_STATE;

function connecting(extra) {
    return { ...INITIAL_STATE, phase: PHASE.CONNECTING, running: true, connection: 'connecting', ...extra };
}

function mining(extra) {
    return { ...INITIAL_STATE, phase: PHASE.MINING, running: true, connection: 'mining', difficulty: 1, hashrate: 27100, ...extra };
}

function problem(code, message = '', percent = null) {
    return { code, message, percent, at: NOW - 60000 };
}

// A session that ended with an error.
function failed(code, message, percent) {
    return { ...INITIAL_STATE, phase: PHASE.ERROR, error: problem(code, message, percent) };
}

function shareAt(result, at = NOW, reason = '', code = null) {
    return { result, id: 7, at, reason, code, blockCandidate: false };
}

const offline = (extra) => connecting({ connection: 'disconnected', retryAt: NOW + 5000, ...extra });

// Trouble the app does not get out of quickly: the session goes on, in the
// error phase, with a long wait before each new attempt.
function retrying(code, connection, msLeft, extra) {
    return {
        ...INITIAL_STATE, phase: PHASE.ERROR, running: true, connection, retryAt: NOW + msLeft, error: problem(code), ...extra,
    };
}

// The pool refused the sign-in once (retried with a warning), and twice in a row.
const refusedOnce = (extra) => connecting({
    connection: 'refused', retryAt: NOW + 60000, error: problem('AUTH_FAILED', 'Invalid bitcoin address'), ...extra,
});
const refusedAgain = (extra) => retrying('AUTH_FAILED', 'refused', 300000, extra);
// The mining thread crashed again and again.
const crashLoop = (extra) => retrying('WORKER_CRASHED', 'restarting', 1800000, extra);
// The pool's work was refused again and again: signed in, with nothing to hash
// and nothing to count down to.
const stalled = (extra) => ({
    ...INITIAL_STATE, phase: PHASE.ERROR, running: true, connection: 'authorized', error: problem('PAYOUT_MISMATCH', '', 85), ...extra,
});

// A connection report as the worker posts it, and the state after a run of
// worker messages: for the cases that take their states from the real reducer.
const report = (state, details) => ({ type: 'state', state, ...details });

function play(messages, now, state = { ...INITIAL_STATE, running: true }) {
    return messages.reduce((current, message) => applyWorkerMessage(current, message, now), state);
}

function view(state, options = {}) {
    const locale = options.locale || 'en';
    return buildView({ state, config: { walletAddress: WALLET }, t: TRANSLATORS[locale], locale, now: NOW, ...options });
}

// { pill: { text } } -> { 'pill.text': ... }, so every field has one name.
function flatten(value, prefix = '') {
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (
        item !== null && typeof item === 'object' ? Object.entries(flatten(item, `${prefix}${key}.`)) : [[`${prefix}${key}`, item]]
    )));
}

function label(state) {
    return [state.phase, state.connection, state.lastShare && state.lastShare.result, state.error && state.error.code].join('/');
}

// Sessions, last shares and trouble, in every combination that reads differently.
function everyState() {
    const sessions = [
        IDLE, failed('NO_WALLET'), failed('WORKER_START_FAILED', 'Cannot find module'),
        refusedOnce(), refusedAgain(), crashLoop(), stalled(),
        connecting(), connecting({ connection: 'connected' }), connecting({ connection: 'authorized' }),
        // A retry time that outlived its countdown must not matter to anything.
        connecting({ connection: 'connected', retryAt: NOW + 5000 }),
        offline(), connecting({ connection: 'restarting', retryAt: NOW + 30000 }),
        mining(), mining({ hashrate: 0, difficulty: null }),
    ];
    const shares = [null, ...['submitted', 'accepted', 'rejected', 'unknown'].map((result) => shareAt(result, NOW, 'Above target'))];
    const troubles = [{}, { error: problem('SOCKET', 'read ECONNRESET'), notice: 'Pool maintenance at noon' }];
    return sessions.flatMap((session) => shares.flatMap((lastShare) => troubles
        .filter((trouble) => session.running || !trouble.error)
        .map((trouble) => ({ ...session, lastShare, ...trouble }))));
}

const SHAPE = {
    phase: 'string', running: 'boolean', 'pill.text': 'string', 'pill.tone': 'string', 'pill.pulse': 'boolean',
    hashrate: 'string', 'detail.text': 'string', 'detail.tone': 'string', 'shares.counts': 'string', 'shares.last': 'string',
    'button.text': 'string', 'button.active': 'boolean', walletError: 'string', errorAt: 'number', tooltip: 'string',
};

// Every field is there, of the right type, and reads like finished text.
function assertComplete(shown, where) {
    const fields = flatten(shown);
    assert.deepStrictEqual(Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, typeof value])), SHAPE, where);
    for (const [name, value] of Object.entries(fields)) {
        if (typeof value !== 'string') continue;
        assert.ok(value !== '' || name === 'walletError', `${where}: ${name} is empty`);
        // A placeholder nobody filled in, a value that is not text, or a
        // catalog key shown in place of its text.
        const unfinished = /[{}]|undefined|null|NaN|\[object|\b(status|detail|error|share|reject|ui|tray|unit)\.\w/;
        assert.ok(!unfinished.test(value), `${where}: ${name} reads "${value}"`);
    }
}

// --- Status pill, speed, button, tooltip --------------------------------------

function pillAndButtonFollowThePhase() {
    const [start, stop] = [{ text: 'Start mining', active: false }, { text: 'Stop', active: true }];
    const rows = [
        [IDLE, { text: 'Idle', tone: 'idle', pulse: false }, start],
        [connecting(), { text: 'Connecting', tone: 'busy', pulse: false }, stop],
        // Waiting to reconnect or to be restarted is still a running session:
        // the button has to offer the way out of it.
        [offline(), { text: 'Connecting', tone: 'busy', pulse: false }, stop],
        [connecting({ connection: 'restarting', retryAt: NOW + 1000 }), { text: 'Connecting', tone: 'busy', pulse: false }, stop],
        // Only real hashing pulses: it is the sign that the CPU is at work.
        [mining(), { text: 'Mining', tone: 'ok', pulse: true }, stop],
        [failed('WORKER_START_FAILED'), { text: 'Error', tone: 'error', pulse: false }, start],
        // One refusal by the pool is retried like a lost connection.
        [refusedOnce(), { text: 'Connecting', tone: 'busy', pulse: false }, stop],
        // Trouble that lasts is an error. The session goes on, so the button
        // still offers the way out of it.
        [refusedAgain(), { text: 'Error', tone: 'error', pulse: false }, stop],
        [crashLoop(), { text: 'Error', tone: 'error', pulse: false }, stop],
        [stalled(), { text: 'Error', tone: 'error', pulse: false }, stop],
    ];
    for (const [state, pill, button] of rows) {
        const shown = view(state);
        assert.deepStrictEqual([shown.pill, shown.button], [pill, button], label(state));
        assert.deepStrictEqual([shown.phase, shown.running], [state.phase, state.running], label(state));
    }
    // A phase this version does not know still gets a colour the page has a
    // rule for, also when its name is one that every object inherits.
    for (const phase of ['PAUSED', 'constructor', 'toString']) assert.strictEqual(view({ ...IDLE, phase }).pill.tone, 'idle', phase);
}

function aShareAnswerFlashesForThreeSeconds() {
    assert.strictEqual(SHARE_FLASH_MS, 3000);
    const steady = { text: 'Mining', tone: 'ok', pulse: true };
    const flashes = [
        ['submitted', { text: 'Share sent', tone: 'gold', pulse: false }],
        ['accepted', { text: 'Accepted', tone: 'gold', pulse: false }],
        ['rejected', { text: 'Rejected', tone: 'error', pulse: false }],
    ];
    for (const [result, pill] of flashes) {
        const state = mining({ lastShare: shareAt(result) });
        for (const age of [0, 1, SHARE_FLASH_MS - 1]) {
            assert.deepStrictEqual(view(state, { now: NOW + age }).pill, pill, `${result}, ${age} ms old`);
        }
        assert.deepStrictEqual(view(state, { now: NOW + SHARE_FLASH_MS }).pill, steady, `${result}: over after three seconds`);
        // The flash replaces "Mining" and nothing else. Any other status is
        // news the pill must not hide: least of all a connection that was lost
        // a second after the pool answered.
        for (const session of [connecting(), offline(), IDLE, failed('WORKER_START_FAILED'), refusedAgain(), crashLoop()]) {
            const fresh = { ...session, lastShare: shareAt(result) };
            assert.deepStrictEqual(view(fresh).pill, view(session).pill, `${result} flashed in ${label(session)}`);
        }
    }
    // "No answer" is not news to flash.
    assert.deepStrictEqual(view(mining({ lastShare: shareAt('unknown') })).pill, steady);
    // A share from "the future" (the system clock was set back): flashing it
    // until the clock catches up would last far longer than three seconds.
    for (const ahead of [1, 3600000]) {
        assert.deepStrictEqual(view(mining({ lastShare: shareAt('accepted', NOW + ahead) })).pill, steady, `${ahead} ms ahead`);
    }
}

// Seen in a real run: the pool accepted a share and dropped the line a moment
// later, and for three seconds the pill said "Accepted" in gold above a line
// that said the connection was lost.
function aLostConnectionIsNotHiddenByAFlash() {
    const mined = play([
        report('mining', { difficulty: 1 }), { type: 'hashrate', hashrate: 27100 },
        { type: 'share_submitted', id: 100, blockCandidate: false }, { type: 'share_accepted', id: 100, blockCandidate: false },
    ], NOW);
    assert.strictEqual(view(mined, { now: NOW + 500 }).pill.text, 'Accepted', 'premise: while mining goes on, the answer is flashed');
    const lost = play([{ type: 'error', code: 'SOCKET', message: 'read ECONNRESET' }, report('disconnected', { retryInMs: 5000 })],
        NOW + 500, mined);
    const shown = view(lost, { now: NOW + 600 });
    assert.deepStrictEqual(shown.pill, { text: 'Connecting', tone: 'busy', pulse: false });
    assert.deepStrictEqual(shown.detail, { text: 'Network problem: read ECONNRESET. Connection lost. Trying again in 5 s.', tone: 'warn' });
    assert.ok(shown.shares.last.startsWith('Last share: accepted'), 'the answer itself is not lost: the share line has it');
    // From here on the clock is needed for the countdown, and only for that.
    assert.deepStrictEqual([needsTick(lost, NOW + 600), needsTick(lost, NOW + 5500)], [true, false]);
}

function theSpeedIsShownOnlyWhileMining() {
    const rows = [
        [mining(), '27.1 kH/s', 'Moonshot Miner: Mining, 27.1 kH/s'],
        [mining({ hashrate: 950 }), '950 H/s', 'Moonshot Miner: Mining, 950 H/s'],
        [mining({ hashrate: 1250000 }), '1.25 MH/s', 'Moonshot Miner: Mining, 1.25 MH/s'],
        // The first sweep is not finished: there is no figure to put in the tray yet.
        [mining({ hashrate: 0 }), '0 H/s', 'Moonshot Miner: Mining'],
        // A figure left in the state is not shown while nothing is being hashed.
        [connecting({ hashrate: 27100 }), '0 H/s', 'Moonshot Miner: Connecting'],
        [offline({ hashrate: 27100 }), '0 H/s', 'Moonshot Miner: Connecting'],
        [{ ...IDLE, hashrate: 27100 }, '0 H/s', 'Moonshot Miner: Idle'],
        [{ ...failed('WORKER_START_FAILED'), hashrate: 27100 }, '0 H/s', 'Moonshot Miner: Error'],
        [refusedAgain({ hashrate: 27100 }), '0 H/s', 'Moonshot Miner: Error'],
    ];
    for (const [state, hashrate, tooltip] of rows) {
        const shown = view(state);
        assert.deepStrictEqual([shown.hashrate, shown.tooltip], [hashrate, tooltip], label(state));
    }
}

// --- Detail line ------------------------------------------------------------

function anIdleMinerSaysWhatToDoNext() {
    assert.deepStrictEqual(view(IDLE).detail, { text: 'Not mining.', tone: 'muted' });
    // Without an address the Start button cannot work: say so before it is pressed.
    for (const config of [{ walletAddress: '' }, { walletAddress: undefined }, {}]) {
        assert.deepStrictEqual(view(IDLE, { config }).detail,
            { text: 'Open Settings and enter your Bitcoin address to start.', tone: 'muted' }, JSON.stringify(config));
    }
}

function theDetailFollowsTheConnection() {
    const texts = {
        connecting: 'Connecting to the pool...',
        connected: 'Connected. Signing in...',
        authorized: 'Signed in. Waiting for work from the pool...',
        disconnected: 'Connection lost. Trying again in 5 s.',
        restarting: 'The miner stopped unexpectedly. Restarting in 5 s.',
        refused: 'Trying again in 5 s.',
    };
    for (const [connection, text] of Object.entries(texts)) {
        // Waiting for a retry means something went wrong: that is not small print.
        const waitsForARetry = text.includes(' in 5 s');
        const retryAt = waitsForARetry ? NOW + 5000 : null;
        assert.deepStrictEqual(view(connecting({ connection, retryAt })).detail,
            { text, tone: waitsForARetry ? 'warn' : 'muted' }, connection);
    }
    // A step this version does not know reads as plain "connecting" and counts
    // nothing down, also when its name is one that every object inherits.
    for (const connection of ['resuming', 'constructor', 'toString']) {
        const state = connecting({ connection, retryAt: NOW + 5000 });
        assert.deepStrictEqual(view(state).detail, { text: texts.connecting, tone: 'muted' }, connection);
        assert.strictEqual(needsTick(state, NOW), false, connection);
    }
}

// The seconds are rounded up, so that "1 s" is shown for the last second only,
// and a retry that is due or overdue never reads "0 s" or "-3 s".
function theCountdownNeverGoesBelowOneSecond() {
    const rows = [[60000, 60], [5000, 5], [4001, 5], [4000, 4], [1001, 2], [1000, 1], [1, 1], [0, 1], [-1, 1], [-60000, 1]];
    for (const connection of ['disconnected', 'restarting', 'refused']) {
        for (const [msLeft, seconds] of rows) {
            const { text } = view(connecting({ connection, retryAt: NOW + msLeft })).detail;
            assert.ok(text.endsWith(` in ${seconds} s.`), `${connection}, ${msLeft} ms left: "${text}"`);
        }
        const { text } = view(connecting({ connection, retryAt: null })).detail;
        assert.ok(text.endsWith(' in 1 s.'), `${connection}, no time known: "${text}"`);
    }
}

// A long wait is counted in whole minutes, rounded up: the line never says
// less than is left. The last minute and a half is counted in seconds.
function aLongWaitIsCountedInMinutes() {
    const rows = [
        [1800000, '30 minutes'], [1740001, '30 minutes'], [1740000, '29 minutes'], [300000, '5 minutes'], [120001, '3 minutes'],
        [120000, '2 minutes'], [90001, '2 minutes'], [90000, '90 s'], [60000, '60 s'], [1000, '1 s'], [0, '1 s'], [-5000, '1 s'],
    ];
    for (const [msLeft, wait] of rows) {
        const retryAt = NOW + msLeft;
        for (const state of [refusedOnce({ retryAt }), refusedAgain({ retryAt }), crashLoop({ retryAt })]) {
            const { text } = view(state).detail;
            assert.ok(text.endsWith(` Trying again in ${wait}.`), `${label(state)}, ${msLeft} ms left: "${text}"`);
        }
    }
    for (const state of [refusedAgain({ retryAt: null }), crashLoop({ retryAt: null })]) {
        assert.ok(view(state).detail.text.endsWith(' Trying again in 1 s.'), `${label(state)}, no time known`);
    }
}

// Trouble the app cannot get out of quickly is an error. The line says what is
// wrong, and that the app goes on trying, and when.
function troubleThatIsRetriedSaysWhen() {
    assert.deepStrictEqual(view(refusedOnce()).detail,
        { text: 'The pool did not accept your address. Trying again in 60 s.', tone: 'warn' });
    assert.deepStrictEqual(view(refusedAgain()).detail,
        { text: 'The pool did not accept your address. Trying again in 5 minutes.', tone: 'error' });
    assert.deepStrictEqual(view(crashLoop()).detail, {
        text: 'The miner stopped unexpectedly several times. See the log folder. Trying again in 30 minutes.', tone: 'error',
    });
    assert.strictEqual(view(refusedAgain(), { locale: 'zh-TW' }).detail.text, '礦池沒有接受你的地址。5 分鐘後再試一次。');
    assert.strictEqual(view(crashLoop(), { locale: 'zh-TW' }).detail.text, '礦工連續意外停止，請查看紀錄資料夾。30 分鐘後再試一次。');
    assert.strictEqual(view(refusedOnce(), { locale: 'zh-TW' }).detail.text, '礦池沒有接受你的地址。60 秒後再試一次。');
    // Work that keeps being refused: there is no next attempt to count down
    // to. The app stays signed in and waits for work it can take.
    assert.deepStrictEqual(view(stalled()).detail, {
        text: 'Refused work that does not pay your address (85% instead of about 98%). Waiting for work that can be mined.',
        tone: 'error',
    });
    assert.strictEqual(view(stalled(), { locale: 'zh-TW' }).detail.text,
        '已拒絕不付款到你地址的工作（只有 85%，正常約 98%）。正在等可以挖的工作。');
    assert.strictEqual(view(stalled({ hashrate: 27100 })).tooltip, 'Moonshot Miner: Error');
    assert.strictEqual(needsTick(stalled(), NOW), false, 'nothing on this line changes with time');
    // The attempt itself reads like any other, with the reason still in front.
    assert.deepStrictEqual(view(connecting({ error: problem('AUTH_FAILED') })).detail,
        { text: 'The pool did not accept your address. Connecting to the pool...', tone: 'warn' });
    // An error that ended the session has nothing to wait for.
    assert.deepStrictEqual(view({ ...failed('NO_WALLET'), retryAt: NOW + 300000 }).detail,
        { text: 'Enter your Bitcoin address first.', tone: 'error' });
}

function miningShowsTheDifficultyAndAnEstimate() {
    // Hashes it takes, on average, to find one share at difficulty 1.
    const perShare = 2 ** 32;
    const rows = [
        // [difficulty, hashes per second, detail]: seconds per share = difficulty * 2^32 / speed
        [1, perShare / 45, 'Mining at difficulty 1. About one share every 45 seconds at this speed.'],
        [2, perShare / 45, 'Mining at difficulty 2. About one share every 1.5 minutes at this speed.'],
        [0.001, 27100, 'Mining at difficulty 0.001. About one share every 2.6 minutes at this speed.'],
        [1, 27100, 'Mining at difficulty 1. About one share every 1.8 days at this speed.'],
        [10000, 27100, 'Mining at difficulty 10,000. About one share every 50 years at this speed.'],
        // Without both figures there is nothing to estimate from.
        [1, 0, 'Mining at difficulty 1.'],
        [null, 27100, 'Mining at difficulty ?.'],
        [0, 27100, 'Mining at difficulty ?.'],
        [null, 0, 'Mining at difficulty ?.'],
    ];
    for (const [difficulty, hashrate, text] of rows) {
        assert.deepStrictEqual(view(mining({ difficulty, hashrate })).detail, { text, tone: 'muted' }, `${difficulty} at ${hashrate}`);
    }
}

function troubleInARunningSessionIsAWarning() {
    const notice = 'Pool maintenance at noon';
    // What went wrong comes first, then what happens next, then what the pool said.
    assert.deepStrictEqual(view(offline({ error: problem('SOCKET', 'read ECONNRESET') })).detail,
        { text: 'Network problem: read ECONNRESET. Connection lost. Trying again in 5 s.', tone: 'warn' });
    assert.deepStrictEqual(view(mining({ error: problem('PROTOCOL', 'not JSON'), notice })).detail, {
        text: 'The pool sent data this miner does not understand. Mining at difficulty 1. '
            + 'About one share every 1.8 days at this speed. Pool message: Pool maintenance at noon.',
        tone: 'warn',
    });
    // A message from the pool is information, not a problem.
    assert.deepStrictEqual(view(connecting({ notice })).detail,
        { text: 'Connecting to the pool... Pool message: Pool maintenance at noon.', tone: 'muted' });
    assert.deepStrictEqual(view(mining({ hashrate: 0, notice })).detail,
        { text: 'Mining at difficulty 1. Pool message: Pool maintenance at noon.', tone: 'muted' });
    // Once the session is over, the reason is all there is to say.
    assert.deepStrictEqual(view(failed('WORKER_START_FAILED', 'Cannot find module')).detail,
        { text: 'The miner could not start: Cannot find module.', tone: 'error' });
}

// The line is made of up to three parts, and two of them can end in words
// that somebody else wrote (the operating system, the pool). Each part must
// read as a sentence, or the next one seems to continue it.
function everyPartOfTheLineIsASentence() {
    const lost = (message, locale) => view(offline({ error: problem('SOCKET', message) }), { locale }).detail.text;
    assert.strictEqual(lost('read ECONNRESET'), 'Network problem: read ECONNRESET. Connection lost. Trying again in 5 s.');
    // Words that already end a sentence are left as they are, in either script.
    for (const ending of ['.', '!', '?', '...', '。', '！', '？', '…']) {
        assert.strictEqual(lost(`the line dropped${ending}`),
            `Network problem: the line dropped${ending} Connection lost. Trying again in 5 s.`, ending);
    }
    assert.strictEqual(lost('  read ECONNRESET \t'), 'Network problem: read ECONNRESET. Connection lost. Trying again in 5 s.');
    // Chinese sentences end in a full-width stop and need no space after it.
    assert.strictEqual(lost('read ECONNRESET', 'zh-TW'), '網路問題：read ECONNRESET。連線中斷，5 秒後重試。');
    assert.strictEqual(lost('已中斷。', 'zh-TW'), '網路問題：已中斷。連線中斷，5 秒後重試。');
    assert.strictEqual(view(mining({ hashrate: 0, notice: '中午維護' }), { locale: 'zh-TW' }).detail.text,
        '挖礦中，難度 1。礦池訊息：中午維護。');
    // The same sentence under the address field of the settings.
    for (const locale of ['en', 'zh-TW']) {
        const shown = view(failed('INVALID_WALLET'), { locale });
        assert.strictEqual(shown.walletError, shown.detail.text, locale);
    }
}

// --- Errors -----------------------------------------------------------------

function everyErrorCodeHasWordsOfItsOwn() {
    const raw = 'RAW TEXT FROM THE WORKER';
    for (const code of ALL_CODES) {
        const [english, chinese] = ['en', 'zh-TW'].map((locale) => view(failed(code, raw), { locale }).detail.text);
        assert.notStrictEqual(english, raw, `${code} has no text of its own`);
        assert.notStrictEqual(chinese, english, `${code} is not translated`);
        // With or without a message to quote, the sentence has no hole in it:
        // no placeholder left over, and no colon with nothing after it.
        const unquoted = ['en', 'zh-TW'].map((locale) => view(failed(code, ''), { locale }).detail.text);
        for (const text of [english, chinese, ...unquoted]) {
            assert.ok(text !== '' && !/[{}]|[:：]\s*$/.test(text), `${code} reads "${text}"`);
        }
    }
    const samples = [
        [failed('AUTH_FAILED', 'Invalid bitcoin address'), 'The pool did not accept your address.'],
        [failed('POOL_FLOOD', 'The pool sent more lines than a pool has reason to'), 'The pool sent too many messages.'],
        [failed('SOCKET', 'read ECONNRESET'), 'Network problem: read ECONNRESET.'],
        [failed('WORKER_START_FAILED', 'Cannot find module'), 'The miner could not start: Cannot find module.'],
        [failed('PAYOUT_MISMATCH', 'pays someone else', 12.5), 'Refused work that does not pay your address (12.5% instead of about 98%).'],
        // Work that pays nothing at all is a figure too; only a missing one is unknown.
        [failed('PAYOUT_MISMATCH', 'pays someone else', 0), 'Refused work that does not pay your address (0% instead of about 98%).'],
        [failed('PAYOUT_MISMATCH', 'pays someone else', null), 'Refused work that does not pay your address (?% instead of about 98%).'],
        // An error in this app's own code: what it was is for the log.
        [failed('INTERNAL', 'Could not handle a pool message: target fault'), 'Internal error. See the log folder.'],
        // A code this version has no words for: its message could be anybody's
        // words, so the code is all that is shown. The log has the message.
        [failed('SOMETHING_NEW', 'the pool said no'), 'Error SOMETHING_NEW. See the log folder.'],
        [failed('SOMETHING_NEW', ''), 'Error SOMETHING_NEW. See the log folder.'],
        [failed('UNKNOWN', 'odd'), 'Error UNKNOWN. See the log folder.'],
        // Names every object inherits are not catalog entries either.
        [failed('constructor', 'odd'), 'Error constructor. See the log folder.'],
        [failed('toString', 'odd'), 'Error toString. See the log folder.'],
    ];
    for (const [state, text] of samples) {
        assert.deepStrictEqual(view(state).detail, { text, tone: 'error' }, state.error.code);
        // The same words when it is a warning in a session that goes on.
        assert.ok(view(connecting({ error: state.error })).detail.text.startsWith(`${text} `), state.error.code);
    }
}

// The lists at the top of this file are what every case here walks through.
// A code that the sources report and the lists leave out would go untested,
// and would be shown as a bare code.
function everyCodeInTheSourcesIsListedHere() {
    const root = path.join(__dirname, '..');
    const sources = ['miner.worker.js', ...fs.readdirSync(path.join(root, 'lib')).map((name) => `lib/${name}`)];
    const found = new Set();
    for (const file of sources) {
        const text = fs.readFileSync(path.join(root, file), 'utf8');
        // Where a code is written: as an argument, as a property, as a constant,
        // as what a function returns, and as the last part of a "? :" choice.
        for (const [, code] of text.matchAll(/(?:\b(?:reportError|fail)\(|\bcode: |_CODE = |\breturn | : )'([A-Z][A-Z_]+)'/g)) found.add(code);
    }
    for (const code of ['SOCKET', 'AUTH_FAILED', 'PAYOUT_MISMATCH', 'INVALID_WALLET', 'NO_WALLET', 'UNSUPPORTED_WALLET', 'WORKER_CRASHED']) {
        assert.ok(found.has(code), `premise: the search finds ${code}`);
    }
    assert.deepStrictEqual([...found].filter((code) => !ALL_CODES.includes(code)), [], 'reported, and not in the lists above');
    assert.deepStrictEqual(ALL_CODES.filter((code) => !found.has(code)), [], 'in the lists above, and reported nowhere');
}

// Stratum is plaintext: what the pool says can be written by anybody on the
// network path. Such words are shown in one place, behind the label "Pool
// message". They are never part of what the app itself says is wrong.
function wordsFromThePoolStayOutOfErrors() {
    // Codes whose message comes from this computer: the operating system, or the app's own code.
    const ownWords = ['SOCKET', 'WORKER_START_FAILED'];
    const error = (code) => problem(code, POOL_WORDS);
    for (const code of [...ALL_CODES, 'SOMETHING_NEW', 'UNKNOWN'].filter((each) => !ownWords.includes(each))) {
        const states = [
            failed(code, POOL_WORDS), connecting({ error: error(code) }), mining({ error: error(code) }),
            offline({ error: error(code) }), retrying(code, 'refused', 300000, { error: error(code) }),
        ];
        for (const state of states) {
            for (const locale of ['en', 'zh-TW']) {
                const shown = JSON.stringify(view(state, { locale }));
                assert.ok(!shown.includes('example.test'), `${code} in ${label(state)} (${locale}): ${shown}`);
            }
        }
    }
    // The reason a pool gives for refusing a share is in the log, and only there.
    for (const code of [23, null]) {
        const refused = mining({ lastShare: shareAt('rejected', NOW, POOL_WORDS, code) });
        assert.ok(!JSON.stringify(view(refused)).includes('example.test'), `a rejected share with code ${code}`);
    }
    // The one place for them says whose words they are.
    assert.strictEqual(view(mining({ hashrate: 0, notice: POOL_WORDS })).detail.text,
        `Mining at difficulty 1. Pool message: ${POOL_WORDS}.`);
    // A message of the pool is shown behind that label, at the end of the
    // line, and in no other part of the view.
    for (const state of [connecting(), connecting({ connection: 'authorized' }), offline(), refusedOnce(), mining()]) {
        for (const locale of ['en', 'zh-TW']) {
            const shown = flatten(view({ ...state, notice: POOL_WORDS }, { locale }));
            const parts = Object.keys(shown).filter((key) => String(shown[key]).includes('example.test'));
            assert.deepStrictEqual(parts, ['detail.text'], `${label(state)} (${locale})`);
            const labelled = TRANSLATORS[locale]('detail.notice', { message: POOL_WORDS });
            assert.ok(shown['detail.text'].endsWith(`${labelled}${TRANSLATORS[locale]('text.stop')}`), shown['detail.text']);
            assert.strictEqual(shown['detail.text'].split('example.test').length, 2, 'said once');
        }
    }
    // In the error phase the line is the app's own: what is wrong, and what happens next.
    for (const state of [failed('NO_WALLET'), failed('WORKER_START_FAILED', 'out of threads'), refusedAgain(), crashLoop(), stalled()]) {
        const shown = JSON.stringify(view({ ...state, notice: POOL_WORDS }));
        assert.ok(!shown.includes('example.test'), `${label(state)}: ${shown}`);
    }
}

// walletError makes the page open the settings on the address field: right for
// an address problem, an annoyance for anything else.
function onlyAddressErrorsOpenTheSettings() {
    const expected = {
        NO_WALLET: 'Enter your Bitcoin address first.',
        INVALID_WALLET: 'This is not a valid Bitcoin address. Check it for typing mistakes.',
        UNSUPPORTED_WALLET: 'This kind of Bitcoin address cannot be used here. Use one that starts with 1, 3, bc1q or bc1p.',
    };
    for (const code of [...ALL_CODES, 'SOMETHING_NEW']) {
        const error = problem(code, 'Invalid address');
        assert.strictEqual(view({ ...failed(code), error }).walletError, expected[code] || '', code);
        // The same code while the session goes on is a warning in the detail line.
        for (const state of [connecting({ error }), mining({ error }), { ...IDLE, error }]) {
            assert.strictEqual(view(state).walletError, '', `${code} in phase ${state.phase}`);
        }
    }
    for (const state of [IDLE, connecting(), mining()]) assert.strictEqual(view(state).walletError, '', label(state));
    // A refusal by the pool is not one of them: the address passed every check
    // this app can make, and nobody on the network may open the settings.
    for (const state of [refusedOnce(), refusedAgain(), crashLoop(), failed('AUTH_FAILED')]) {
        assert.strictEqual(view(state).walletError, '', label(state));
    }
    for (const locale of ['en', 'zh-TW']) {
        assert.strictEqual(view(failed('UNSUPPORTED_WALLET'), { locale }).walletError, TRANSLATORS[locale]('error.UNSUPPORTED_WALLET'));
    }
}

// The page reacts once to each occurrence of an error, and tells occurrences
// apart by this number.
function errorAtNamesOneOccurrenceOfAnError() {
    for (const state of [IDLE, connecting(), mining()]) assert.strictEqual(view(state).errorAt, 0, label(state));
    const first = failed('NO_WALLET');
    const second = { ...first, error: { ...first.error, at: first.error.at + 4000 } };
    assert.strictEqual(view(first).errorAt, first.error.at);
    // Start pressed twice: the same words, two occurrences.
    assert.strictEqual(view(second).errorAt, first.error.at + 4000);
    assert.strictEqual(view(second).walletError, view(first).walletError);
    // It is the time of the error, not of the view: the refresh a second later
    // must not look like a new error.
    assert.strictEqual(view(first, { now: NOW + 1000 }).errorAt, first.error.at);
    assert.strictEqual(view(mining({ error: problem('PROTOCOL') })).errorAt, NOW - 60000, 'a warning has a time too');
}

// --- Share lines ------------------------------------------------------------

function theShareLinesGiveTheTotalsAndTheLastAnswer() {
    assert.strictEqual(view(IDLE).shares.counts, 'Accepted 0 · Rejected 0');
    assert.strictEqual(view(mining({ shares: { accepted: 12, rejected: 3 } })).shares.counts, 'Accepted 12 · Rejected 3');

    const at = NOW - 90 * 60 * 1000;
    // Local time: computed here, because it depends on where the test runs.
    const [time, chineseTime] = [formatTime(at, 'en'), formatTime(at, 'zh-TW')];
    assert.ok(/\d/.test(time) && time !== chineseTime, 'premise: each language writes the time its own way');
    const lines = [
        [null, 'No share answered yet.'],
        [shareAt('submitted', at), 'Share sent. Waiting for the pool...'],
        [shareAt('accepted', at), `Last share: accepted, ${time}`],
        // Why the pool said no, in this app's words: the pool's code decides.
        [shareAt('rejected', at, 'Stale', 21), `Last share: rejected (the work was out of date), ${time}`],
        [shareAt('rejected', at, 'Duplicate', 22), `Last share: rejected (it was sent twice), ${time}`],
        [shareAt('rejected', at, 'Above target', 23), `Last share: rejected (it was below the pool's difficulty), ${time}`],
        [shareAt('rejected', at, 'Unauthorized worker', 24), `Last share: rejected (the miner was not signed in), ${time}`],
        [shareAt('rejected', at, 'Not subscribed', 25), `Last share: rejected (the miner was not signed in), ${time}`],
        // Any other code, or none: the pool's own words are in the log.
        ...[20, 26, 0, -23, 23.5, '23', null, undefined, NaN].map((code) => (
            [shareAt('rejected', at, 'Ntime out of range', code), `Last share: rejected (the log has the pool's reason), ${time}`])),
        [shareAt('unknown', at, 'timeout'), `Last share: no answer from the pool, ${time}`],
    ];
    for (const [lastShare, text] of lines) {
        // History: the same in every phase, and the same an hour later.
        const sessions = [mining(), connecting(), IDLE, failed('NO_WALLET')];
        for (const state of sessions.map((session) => ({ ...session, lastShare }))) {
            assert.strictEqual(view(state).shares.last, text, label(state));
            assert.strictEqual(view(state, { now: NOW + 3600000 }).shares.last, text, label(state));
        }
    }
    // The totals are kept across restarts, the last answer is not. After a
    // restart the second line must not seem to deny the first.
    for (const shares of [{ accepted: 12, rejected: 0 }, { accepted: 0, rejected: 1 }]) {
        for (const state of [mining({ shares }), connecting({ shares }), { ...IDLE, shares }]) {
            assert.strictEqual(view(state).shares.last, 'No share answered since the app started.', label(state));
        }
        assert.strictEqual(view(mining({ shares, lastShare: shareAt('accepted', at) })).shares.last, `Last share: accepted, ${time}`);
    }
    assert.strictEqual(view(mining({ shares: { accepted: 3, rejected: 0 } }), { locale: 'zh-TW' }).shares.last,
        '這次啟動後還沒有收到 share 的回覆。');
    const chinese = view(mining({ lastShare: shareAt('accepted', at) }), { locale: 'zh-TW' }).shares.last;
    assert.ok(chinese.endsWith(chineseTime), `"${chinese}" does not end with ${chineseTime}`);
    assert.strictEqual(view(mining({ lastShare: shareAt('rejected', at, 'Stale', 21) }), { locale: 'zh-TW' }).shares.last,
        `上一個 share：被拒絕（工作已過期），${chineseTime}`);
}

// --- needsTick --------------------------------------------------------------

function aTickIsDueWhileACountdownOrAFlashIsShown() {
    const rows = [
        [IDLE, NOW, false], [connecting(), NOW, false], [mining(), NOW, false], [failed('NO_WALLET'), NOW, false],
        // A countdown runs until its time has come. From then on it stays at "1 s".
        [offline(), NOW, true], [offline(), NOW + 4999, true], [offline(), NOW + 5000, false], [offline(), NOW + 60000, false],
        [connecting({ connection: 'restarting', retryAt: NOW + 1000 }), NOW, true],
        [connecting({ connection: 'disconnected', retryAt: null }), NOW, false],
        // A time left behind in a state that shows no countdown.
        [{ ...IDLE, retryAt: NOW + 5000 }, NOW, false], [mining({ retryAt: NOW + 5000 }), NOW, false],
        [{ ...failed('NO_WALLET'), retryAt: NOW + 5000 }, NOW, false],
        [mining({ connection: 'disconnected', retryAt: NOW + 5000 }), NOW, false],
        [{ ...IDLE, connection: 'restarting', retryAt: NOW + 5000 }, NOW, false],
        // Trouble that is retried counts down too, for as long as the wait lasts.
        [refusedOnce(), NOW, true], [refusedOnce(), NOW + 60000, false],
        [refusedAgain(), NOW, true], [refusedAgain(), NOW + 299999, true], [refusedAgain(), NOW + 300000, false],
        [crashLoop(), NOW, true], [crashLoop(), NOW + 1800000, false],
        // Refused work that lasts waits for the pool, not for a moment in time.
        [stalled(), NOW, false], [stalled({ retryAt: NOW + 5000 }), NOW, false],
        // A session that ended waits for nothing, whatever was left in its state.
        [{ ...failed('NO_WALLET'), connection: 'restarting', retryAt: NOW + 5000 }, NOW, false],
        [{ ...failed('NO_WALLET'), connection: 'refused', retryAt: NOW + 5000 }, NOW, false],
        // A flash has to be taken down again when its three seconds are over.
        ...['submitted', 'accepted', 'rejected'].flatMap((result) => [
            [mining({ lastShare: shareAt(result) }), NOW, true],
            [mining({ lastShare: shareAt(result) }), NOW + SHARE_FLASH_MS - 1, true],
            [mining({ lastShare: shareAt(result) }), NOW + SHARE_FLASH_MS, false],
            // Outside mining there is no flash, so there is no tick for one.
            [connecting({ lastShare: shareAt(result) }), NOW, false],
            [{ ...IDLE, lastShare: shareAt(result) }, NOW, false],
            [{ ...failed('NO_WALLET'), lastShare: shareAt(result) }, NOW, false],
        ]),
        [mining({ lastShare: shareAt('unknown') }), NOW, false],
        [mining({ lastShare: shareAt('accepted', NOW + 1) }), NOW, false],
        // An answer that arrives while the line is down keeps no finished countdown ticking.
        [offline({ lastShare: shareAt('accepted', NOW + 5000) }), NOW + 5000, false],
    ];
    rows.forEach(([state, now, expected], index) => {
        assert.strictEqual(needsTick(state, now), expected, `row ${index}: ${label(state)} at +${now - NOW} ms`);
    });
}

// A countdown belongs to the line that shows it. Once the connection has moved
// on ("Connected. Signing in...") nothing on screen counts down any more, so
// there is nothing to tick for: neither after the same messages in the app, nor
// when the time of the retry is still in the state.
function aTickIsNotDueForACountdownNobodySees() {
    for (const next of ['connected', 'authorized']) {
        const reduced = play([report('disconnected', { retryInMs: 5000 }), report(next)], NOW);
        for (const state of [reduced, { ...reduced, retryAt: NOW + 5000 }]) {
            const shown = view(state);
            assert.ok(!/\d/.test(shown.detail.text), `premise: "${shown.detail.text}" shows no countdown`);
            for (const later of [1000, 4000, 60000]) {
                assert.deepStrictEqual(view(state, { now: NOW + later }), shown, 'premise: the view stands still');
            }
            assert.strictEqual(needsTick(state, NOW), false, `a tick was asked for while "${shown.detail.text}" is all there is to see`);
        }
    }
}

function theViewMovesOnlyWhileATickIsDue() {
    const flashes = ['submitted', 'accepted', 'rejected'].map((result) => TRANSLATORS.en(`status.share.${result}`));
    for (const state of everyState()) {
        for (const elapsed of [0, 1, 2999, 3000, 4999, 5000, 29999, 30000, 86400000]) {
            const now = NOW + elapsed;
            const shown = view(state, { now });
            const where = `${label(state)} at +${elapsed} ms`;
            if (needsTick(state, now)) {
                // Asked for a reason: a countdown or a flash is on screen.
                assert.ok(/ in \d+ (s|minutes)\./.test(shown.detail.text) || flashes.includes(shown.pill.text), `${where}: a tick for nothing`);
                continue;
            }
            // Not asked for: time alone changes nothing, however long it takes.
            for (const later of [1, 1000, 3000, 3600000]) {
                assert.deepStrictEqual(view(state, { now: now + later }), shown, `${where}: changed ${later} ms later without a tick`);
            }
        }
    }
}

// --- Whole views ------------------------------------------------------------

function everyViewIsCompleteInBothLanguages() {
    for (const state of everyState()) {
        const [english, chinese] = ['en', 'zh-TW'].map((locale) => flatten(view(state, { locale })));
        assertComplete(view(state), `${label(state)} in en`);
        assertComplete(view(state, { locale: 'zh-TW' }), `${label(state)} in zh-TW`);
        for (const name of Object.keys(SHAPE)) {
            // The language changes the words and nothing else.
            const words = ['pill.text', 'detail.text', 'shares.counts', 'shares.last', 'button.text', 'tooltip'].includes(name);
            if (words) assert.notStrictEqual(chinese[name], english[name], `${label(state)}: ${name} is not translated`);
            else if (name !== 'walletError') assert.strictEqual(chinese[name], english[name], `${label(state)}: ${name}`);
        }
    }
}

// The states above are written by hand. These come from the reducer, in the
// order the worker sends its messages: a field the reducer fills in another
// way than the view expects would show up here.
function viewsOfARealSessionAreComplete() {
    const session = [
        report('connecting', { host: 'stratum.ckpool.org', port: 3333 }), report('connected'),
        { type: 'difficulty', difficulty: 0.001 }, report('authorized'), report('mining', { difficulty: 0.001 }),
        { type: 'hashrate', hashrate: 27100 }, { type: 'share_submitted', id: 100, blockCandidate: false },
        { type: 'share_accepted', id: 100, blockCandidate: false, elapsedMs: 80 }, { type: 'notice', message: 'Pool maintenance at noon' },
        { type: 'share_rejected', id: 101, blockCandidate: false, reason: 'Above target', code: 23 },
        { type: 'error', code: 'PAYOUT_MISMATCH', message: 'pays someone else', percent: 12.5 }, report('authorized'),
        report('mining', { difficulty: 1 }), { type: 'error' }, { type: 'error', code: 'BAD_JOB', message: 'malformed' },
        { type: 'error', code: 'SOCKET', message: 'read ECONNRESET', errno: 'ECONNRESET' },
        { type: 'share_unknown', id: 102, reason: 'disconnected', blockCandidate: false },
        report('disconnected', { reason: 'network error', retryInMs: 5000 }), report('connecting'), report('connected'),
        { type: 'error', code: 'AUTH_FAILED', message: 'Invalid bitcoin address' },
        report('disconnected', { reason: 'sign-in refused', retryInMs: 60000, refusals: 1 }), report('connecting'),
        { type: 'error', code: 'AUTH_FAILED', message: 'Invalid bitcoin address' },
        report('disconnected', { reason: 'sign-in refused', retryInMs: 300000, refusals: 2 }), report('connecting'),
        { type: 'fatal', code: 'INVALID_WALLET', message: 'The wallet address is not a usable Bitcoin address' },
    ];
    session.reduce((state, message, index) => {
        const now = NOW + index * 700;
        const next = applyWorkerMessage(state, message, now);
        assert.notStrictEqual(next, state, `premise: message ${index} (${message.type}) means something to the reducer`);
        for (const locale of ['en', 'zh-TW']) {
            for (const later of [0, 2000, 10000, 400000]) {
                assertComplete(view(next, { locale, now: now + later }), `message ${index} in ${locale}`);
            }
        }
        return next;
    }, { ...INITIAL_STATE, running: true });
}

function buildingAViewChangesNothing() {
    const state = mining({
        lastShare: shareAt('rejected', NOW, 'Above target'), error: problem('PAYOUT_MISMATCH', 'pays someone else', 12.5),
        notice: 'Pool maintenance at noon', shares: { accepted: 12, rejected: 3 },
    });
    const config = { walletAddress: WALLET, cpuLimit: 50 };
    const before = structuredClone({ state, config });
    const first = buildView({ state, config, t: TRANSLATORS.en, locale: 'en', now: NOW });
    needsTick(state, NOW);
    assert.deepStrictEqual({ state, config }, before, 'the state and the settings are only read');
    // The controller hands out frozen states, where a write would be lost
    // without a word: the result must not depend on one.
    const frozen = { ...state, lastShare: Object.freeze(state.lastShare), error: Object.freeze(state.error) };
    const again = buildView({ state: Object.freeze(frozen), config: Object.freeze(config), t: TRANSLATORS.en, locale: 'en', now: NOW });
    assert.deepStrictEqual(again, first);
}

// A tone is a CSS class on the element: without a rule for it the text falls
// back to a colour that says nothing.
function everyToneHasAStyleRule() {
    const styles = fs.readFileSync(path.join(__dirname, '..', 'styles.css'), 'utf8');
    const used = { 'status-indicator': new Set(), detail: new Set() };
    for (const state of everyState()) {
        const shown = view(state);
        used['status-indicator'].add(shown.pill.tone);
        used.detail.add(shown.detail.tone);
    }
    assert.deepStrictEqual([...used['status-indicator']].sort(), ['busy', 'error', 'gold', 'idle', 'ok']);
    assert.deepStrictEqual([...used.detail].sort(), ['error', 'muted', 'warn']);
    for (const [element, tones] of Object.entries(used)) {
        for (const tone of tones) {
            assert.ok(styles.includes(`.${element}.tone-${tone}`), `styles.css has no rule for .${element}.tone-${tone}`);
        }
    }
    assert.ok(styles.includes('.status-indicator.pulse'), 'styles.css has no rule for the pulse');
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    pillAndButtonFollowThePhase, aShareAnswerFlashesForThreeSeconds, aLostConnectionIsNotHiddenByAFlash, theSpeedIsShownOnlyWhileMining,
    anIdleMinerSaysWhatToDoNext, theDetailFollowsTheConnection, theCountdownNeverGoesBelowOneSecond,
    aLongWaitIsCountedInMinutes, troubleThatIsRetriedSaysWhen,
    miningShowsTheDifficultyAndAnEstimate, troubleInARunningSessionIsAWarning, everyPartOfTheLineIsASentence,
    everyErrorCodeHasWordsOfItsOwn, everyCodeInTheSourcesIsListedHere, wordsFromThePoolStayOutOfErrors,
    onlyAddressErrorsOpenTheSettings,
    errorAtNamesOneOccurrenceOfAnError,
    theShareLinesGiveTheTotalsAndTheLastAnswer,
    aTickIsDueWhileACountdownOrAFlashIsShown, aTickIsNotDueForACountdownNobodySees, theViewMovesOnlyWhileATickIsDue,
    everyViewIsCompleteInBothLanguages, viewsOfARealSessionAreComplete, buildingAViewChangesNothing, everyToneHasAStyleRule,
];

module.exports = function run() {
    runCases('view-model', CASES,
        'pill, flash, speed, detail line, countdown, estimate, errors, share lines, ticks, both languages, style rules');
};
