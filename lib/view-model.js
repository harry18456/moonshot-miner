// Turns the miner state into the exact text and colours the window and the
// tray show. Pure: (state, config, translator, clock) -> plain object.
//
// The renderer only copies these values into the page. Keeping the decisions
// here means they are unit-tested in Node and identical in every language.

const { PHASE } = require('./miner-controller');
const {
    formatHashrate, formatDuration, formatWait, formatRejection, formatTime, formatDifficulty,
} = require('./i18n');

// How long the status pill shows a share result before going back to "Mining".
const SHARE_FLASH_MS = 3000;
// Hashes needed, on average, for one share at difficulty 1.
const HASHES_PER_DIFF1_SHARE = 2 ** 32;

const PILL_TONES = Object.freeze({ IDLE: 'idle', CONNECTING: 'busy', MINING: 'ok', ERROR: 'error' });
// The connection states in which a session waits for its next attempt, and
// the text that counts down to it.
const COUNTDOWN_TEXTS = Object.freeze({
    disconnected: 'detail.reconnecting', restarting: 'detail.restarting', refused: 'detail.retrying',
});
const WAITING_TEXTS = Object.freeze({ connected: 'detail.connected', authorized: 'detail.authorized' });
// Errors the user fixes in the address field of the settings panel. A refusal
// by the pool is not one of them: the address passed every check this app can
// make, and nobody on the network may open the settings.
const WALLET_ERRORS = Object.freeze(['NO_WALLET', 'INVALID_WALLET', 'UNSUPPORTED_WALLET']);
// How a sentence can end, in the scripts this app writes.
const SENTENCE_END = /[.!?。！？…]$/;

// Words from outside (the operating system, the pool) seldom end in a full
// stop. Without one, the next sentence on the line seems to continue them.
function sentence(text, t) {
    const trimmed = text.trim();
    return !trimmed || SENTENCE_END.test(trimmed) ? trimmed : `${trimmed}${t('text.stop')}`;
}

// The message of an error is quoted by the few texts whose message comes from
// this computer (the operating system's words for a network problem). What a
// pool said is never quoted here: anybody on the network path could have
// written it. It is in the log.
function errorText(error, t) {
    if (!error) return '';
    const key = `error.${error.code}`;
    const params = {
        code: error.code,
        message: (error.message || '').trim() || error.code,
        percent: error.percent === null ? '?' : error.percent,
    };
    const text = t(key, params);
    // A code without words of its own (the translator returns the key) is
    // shown as the code alone: whose words its message has is not known.
    return sentence(text === key ? t('error.UNKNOWN', params) : text, t);
}

function secondsUntil(retryAt, now) {
    return Number.isFinite(retryAt) ? Math.max(1, Math.ceil((retryAt - now) / 1000)) : 1;
}

// The share result that briefly replaces "Mining" in the status pill. Any
// other status is news the pill must not hide: a lost connection least of all.
function shareFlash(state, now) {
    const share = state.lastShare;
    if (state.phase !== PHASE.MINING || !share || now - share.at >= SHARE_FLASH_MS || now < share.at) return null;
    return ['submitted', 'accepted', 'rejected'].includes(share.result) ? share.result : null;
}

function pillOf(state, t, now) {
    const flash = shareFlash(state, now);
    if (flash) {
        return { text: t(`status.share.${flash}`), tone: flash === 'rejected' ? 'error' : 'gold', pulse: false };
    }
    const tone = Object.hasOwn(PILL_TONES, state.phase) ? PILL_TONES[state.phase] : 'idle';
    return { text: t(`status.${state.phase}`), tone, pulse: state.phase === PHASE.MINING };
}

// A session that waits for its next attempt: after a lost connection or a
// crash (phase CONNECTING), or in trouble that is retried with long waits
// (phase ERROR in a session that goes on).
function countsDown(state) {
    const waits = state.phase === PHASE.CONNECTING || (state.phase === PHASE.ERROR && state.running === true);
    return waits && Object.hasOwn(COUNTDOWN_TEXTS, state.connection);
}

function countdownText(state, t, now) {
    const seconds = secondsUntil(state.retryAt, now);
    // In the error phase the problem is named already: the wait is all that is left to say.
    const key = state.phase === PHASE.ERROR ? 'detail.retrying' : COUNTDOWN_TEXTS[state.connection];
    return t(key, { seconds, wait: formatWait(seconds, t) });
}

function connectingText(state, t, now) {
    if (countsDown(state)) return countdownText(state, t, now);
    return t(Object.hasOwn(WAITING_TEXTS, state.connection) ? WAITING_TEXTS[state.connection] : 'detail.connecting');
}

function miningText(state, t) {
    const difficulty = formatDifficulty(state.difficulty);
    const secondsPerShare = state.hashrate > 0 && state.difficulty > 0
        ? state.difficulty * HASHES_PER_DIFF1_SHARE / state.hashrate
        : 0;
    const interval = formatDuration(secondsPerShare, t);
    return interval ? t('detail.mining.estimate', { difficulty, interval }) : t('detail.mining', { difficulty });
}

function detailOf(state, config, t, now) {
    const problem = errorText(state.error, t);
    if (state.phase === PHASE.ERROR) {
        // What happens next, in a session that goes on: the next attempt, or
        // (the pool's work was refused again and again) the wait for other work.
        const waiting = state.running === true ? t('detail.stalled') : '';
        const next = countsDown(state) ? countdownText(state, t, now) : waiting;
        return { text: [problem, next].filter(Boolean).join(t('text.gap')), tone: 'error' };
    }
    if (state.phase === PHASE.IDLE) {
        return { text: config.walletAddress ? t('detail.idle') : t('detail.noWallet'), tone: 'muted' };
    }
    const base = state.phase === PHASE.MINING ? miningText(state, t) : connectingText(state, t, now);
    const notice = state.notice ? sentence(t('detail.notice', { message: state.notice }), t) : '';
    return {
        text: [problem, base, notice].filter(Boolean).join(t('text.gap')),
        // Waiting for a retry means that something went wrong, named or not.
        tone: problem || countsDown(state) ? 'warn' : 'muted',
    };
}

function lastShareText(state, t, locale) {
    const share = state.lastShare;
    // The totals outlive a restart of the app, the last answer does not.
    if (!share) return t(state.shares.accepted + state.shares.rejected > 0 ? 'share.none.session' : 'share.none');
    if (share.result === 'submitted') return t('share.last.submitted');
    const time = formatTime(share.at, locale);
    if (share.result === 'accepted') return t('share.last.accepted', { time });
    if (share.result === 'rejected') return t('share.last.rejected', { time, reason: formatRejection(share.code, t) });
    return t('share.last.unknown', { time });
}

/**
 * @param {object} input
 * @param {object} input.state    miner-controller state
 * @param {object} input.config   sanitized config
 * @param {(key: string, params?: object) => string} input.t
 * @param {'en'|'zh-TW'} input.locale
 * @param {number} input.now      epoch ms
 * @returns {{
 *   phase: string, running: boolean,
 *   pill: { text: string, tone: string, pulse: boolean },
 *   hashrate: string,
 *   detail: { text: string, tone: string },
 *   shares: { counts: string, last: string },
 *   button: { text: string, active: boolean },
 *   walletError: string,
 *   errorAt: number,
 *   tooltip: string,
 * }}
 */
function buildView({ state, config, t, locale, now }) {
    const rate = state.phase === PHASE.MINING ? state.hashrate : 0;
    const status = t(`status.${state.phase}`);
    const walletProblem = state.phase === PHASE.ERROR && state.error && WALLET_ERRORS.includes(state.error.code);
    return {
        phase: state.phase,
        running: state.running,
        pill: pillOf(state, t, now),
        hashrate: formatHashrate(rate),
        detail: detailOf(state, config, t, now),
        shares: {
            counts: t('share.counts', { accepted: state.shares.accepted, rejected: state.shares.rejected }),
            last: lastShareText(state, t, locale),
        },
        button: { text: state.running ? t('ui.stop') : t('ui.start'), active: state.running },
        // Non-empty when the settings panel should open on the address field.
        walletError: walletProblem ? errorText(state.error, t) : '',
        // Identifies one occurrence of an error (0: none), so the page reacts
        // once to each occurrence and not once to every refresh of the view.
        errorAt: state.error ? state.error.at : 0,
        tooltip: rate > 0
            ? t('tray.tooltip.rate', { status, hashrate: formatHashrate(rate) })
            : t('tray.tooltip', { status }),
    };
}

/**
 * Whether the view changes with time alone (a countdown or a share flash),
 * so the caller knows to refresh it once a second.
 * @param {object} state miner-controller state
 * @param {number} now epoch ms
 * @returns {boolean}
 */
function needsTick(state, now) {
    // Only a countdown that is on screen is worth a refresh.
    if (countsDown(state) && Number.isFinite(state.retryAt) && state.retryAt > now) return true;
    return shareFlash(state, now) !== null;
}

module.exports = { SHARE_FLASH_MS, buildView, needsTick };
