// Main-process side of the miner: owns the worker thread's lifecycle and is the
// single source of truth for "what is the miner doing". Everything the window,
// the tray and the notifications show is derived from the state kept here.
//
// No Electron and no worker_threads imports: the caller injects how to spawn a
// worker, so the whole state machine is unit-tested with a fake worker.

const { startBlocker } = require('./config-validation');
const { maskAddress, maskAddressIn } = require('./btc-address');

const PHASE = Object.freeze({ IDLE: 'IDLE', CONNECTING: 'CONNECTING', MINING: 'MINING', ERROR: 'ERROR' });

// Delay before restarting a crashed worker, by number of recent crashes.
const RESTART_DELAYS_MS = Object.freeze([1000, 5000, 15000, 30000, 60000]);
// More crashes than this inside the window: a quick restart does not fix it.
const MAX_CRASHES = RESTART_DELAYS_MS.length;
const CRASH_WINDOW_MS = 10 * 60 * 1000;
// The worker is then left alone for this long, and the window shows an error.
// Longer than the window, so the count begins again when the wait is over.
const CRASH_LOOP_WAIT_MS = 30 * 60 * 1000;
// The error a refused sign-in is shown as.
const REFUSAL_CODE = 'AUTH_FAILED';
// Time a worker gets to close its socket after a stop request before it is killed.
const STOP_GRACE_MS = 2000;

const INITIAL_STATE = Object.freeze({
    phase: PHASE.IDLE,
    running: false,
    // idle | connecting | connected | authorized | mining | disconnected | refused | restarting
    connection: 'idle',
    hashrate: 0,
    difficulty: null,
    error: null, // { code, message, percent, at }
    notice: null, // text sent by the pool
    retryAt: null, // epoch ms of the next automatic retry
    lastShare: null, // { result, id, at, reason, code, blockCandidate }
    shares: Object.freeze({ accepted: 0, rejected: 0 }),
});

function finiteOr(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function textOf(value) {
    return typeof value === 'string' ? value : '';
}

// Every part of the state is frozen: it is handed to all listeners, and one
// that wrote to it would change what the others see.
function errorOf(message, now) {
    return Object.freeze({
        code: textOf(message.code) || 'UNKNOWN',
        message: textOf(message.message),
        percent: finiteOr(message.percent, null),
        at: now,
    });
}

function shareOf(message, result, now) {
    return Object.freeze({
        result,
        id: finiteOr(message.id, null),
        at: now,
        reason: textOf(message.reason), // the pool's own words: for the log, not for the screen
        code: finiteOr(message.code, null), // the pool's code for a refusal
        blockCandidate: message.blockCandidate === true,
    });
}

// The connection is down and the worker waits for its next attempt. When the
// pool refused the sign-in, one refusal is retried with a warning: ckpool
// refuses a good address while its own bitcoin node gives no answer. From the
// second in a row it is an error the user should see. The session goes on
// either way: the worker keeps trying, with longer and longer waits.
function applyDisconnect(state, message, now) {
    const waiting = { ...state, hashrate: 0, retryAt: now + Math.max(0, finiteOr(message.retryInMs, 0)) };
    const refusals = finiteOr(message.refusals, 0);
    if (refusals < 1) return { ...waiting, phase: PHASE.CONNECTING, connection: 'disconnected' };
    const named = state.error !== null && state.error.code === REFUSAL_CODE;
    return {
        ...waiting,
        phase: refusals > 1 ? PHASE.ERROR : PHASE.CONNECTING,
        connection: 'refused',
        error: named ? state.error : errorOf({ code: REFUSAL_CODE }, now),
    };
}

function applyConnectionState(state, message, now) {
    switch (message.state) {
    case 'connecting':
        // What the pool said belongs to its connection: a new one starts without it.
        return { ...state, phase: PHASE.CONNECTING, connection: 'connecting', hashrate: 0, retryAt: null, notice: null };
    case 'connected':
        return { ...state, phase: PHASE.CONNECTING, connection: 'connected', hashrate: 0, retryAt: null };
    case 'authorized':
        return { ...state, phase: PHASE.CONNECTING, connection: 'authorized', hashrate: 0, retryAt: null };
    case 'mining':
        return {
            ...state,
            phase: PHASE.MINING,
            connection: 'mining',
            difficulty: finiteOr(message.difficulty, state.difficulty),
            error: null,
            retryAt: null,
        };
    case 'disconnected':
        return applyDisconnect(state, message, now);
    default:
        return state;
    }
}

// Most problems are warnings: the session gets out of them by itself. Work
// that is refused again and again is not one of them. The session stays signed
// in, nothing is hashed, and the user should see why.
function applyError(state, message, now) {
    const error = errorOf(message, now);
    return message.lasting === true
        ? { ...state, phase: PHASE.ERROR, connection: 'authorized', hashrate: 0, retryAt: null, error }
        : { ...state, error };
}

/**
 * Pure reducer: the state after one message from the worker.
 * Unknown or malformed messages leave the state unchanged.
 * @param {typeof INITIAL_STATE} state
 * @param {{ type: string }} message
 * @param {number} now epoch ms
 * @returns {typeof INITIAL_STATE}
 */
function applyWorkerMessage(state, message, now) {
    if (!message || typeof message !== 'object') return state;
    switch (message.type) {
    case 'state':
        return applyConnectionState(state, message, now);
    case 'hashrate':
        // A late figure from a sweep that ended as the connection dropped must
        // not show a speed while nothing is being hashed.
        return state.phase === PHASE.MINING
            ? { ...state, hashrate: Math.max(0, finiteOr(message.hashrate, 0)) }
            : state;
    case 'difficulty':
        return { ...state, difficulty: finiteOr(message.difficulty, state.difficulty) };
    case 'error':
        return applyError(state, message, now);
    case 'notice':
        return { ...state, notice: textOf(message.message) || null };
    case 'share_submitted':
        return { ...state, lastShare: shareOf(message, 'submitted', now) };
    case 'share_accepted':
        return {
            ...state,
            lastShare: shareOf(message, 'accepted', now),
            shares: Object.freeze({ ...state.shares, accepted: state.shares.accepted + 1 }),
        };
    case 'share_rejected':
        return {
            ...state,
            lastShare: shareOf(message, 'rejected', now),
            shares: Object.freeze({ ...state.shares, rejected: state.shares.rejected + 1 }),
        };
    case 'share_unknown':
        return { ...state, lastShare: shareOf(message, 'unknown', now) };
    case 'fatal':
        return {
            ...state,
            phase: PHASE.ERROR,
            running: false,
            connection: 'idle',
            hashrate: 0,
            retryAt: null,
            error: errorOf(message, now),
        };
    default:
        return state;
    }
}

function sanitizeCounts(counts) {
    const read = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
    const source = counts && typeof counts === 'object' ? counts : {};
    return Object.freeze({ accepted: read(source.accepted), rejected: read(source.rejected) });
}

// A pool can repeat the address it was given in what it says. The log gets
// shared when asking for help: it shows the address in its short form only.
function withoutAddress(logger, address) {
    const mask = (fields) => (fields !== null && typeof fields === 'object'
        ? Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, maskAddressIn(value, address)]))
        : fields);
    return {
        info: (event, fields) => logger.info(event, mask(fields)),
        warn: (event, fields) => logger.warn(event, mask(fields)),
        error: (event, fields) => logger.error(event, mask(fields)),
    };
}

function logWorkerMessage(logger, message) {
    switch (message.type) {
    case 'state':
        logger.info(`pool_${textOf(message.state) || 'state'}`, {
            host: message.host, port: message.port, reason: message.reason,
            retryInMs: message.retryInMs, refusals: message.refusals, difficulty: message.difficulty,
        });
        break;
    case 'difficulty':
        logger.info('pool_difficulty', { difficulty: message.difficulty });
        break;
    case 'notice':
        logger.info('pool_notice', { message: message.message });
        break;
    case 'error':
        logger.warn('miner_error', {
            code: message.code, message: message.message, percent: message.percent, errno: message.errno, lasting: message.lasting,
        });
        break;
    case 'fatal':
        logger.error('miner_fatal', { code: message.code, message: message.message });
        break;
    case 'share_submitted':
        logger.info('share_submitted', {
            id: message.id, jobId: message.jobId, shareDifficulty: message.shareDifficulty,
            hash: message.hash, extraNonce2: message.extraNonce2, ntime: message.ntime, nonce: message.nonce,
            blockCandidate: message.blockCandidate,
        });
        // Written a second time at the highest level: this is the one line a
        // user will look for if they ever win.
        if (message.blockCandidate === true) logger.error('block_candidate_found', { id: message.id, hash: message.hash });
        break;
    case 'share_accepted':
        logger.info('share_accepted', { id: message.id, elapsedMs: message.elapsedMs, blockCandidate: message.blockCandidate });
        break;
    case 'share_rejected':
        logger.warn('share_rejected', {
            id: message.id, reason: message.reason, code: message.code,
            elapsedMs: message.elapsedMs, blockCandidate: message.blockCandidate,
        });
        break;
    case 'share_unknown':
        logger.warn('share_unknown', { id: message.id, reason: message.reason, blockCandidate: message.blockCandidate });
        break;
    default:
        break; // hashrate and stop confirmations are not worth a log line
    }
}

const SHARE_EVENTS = Object.freeze({
    share_submitted: 'submitted',
    share_accepted: 'accepted',
    share_rejected: 'rejected',
    share_unknown: 'unknown',
});

/**
 * @param {object} deps
 * @param {(workerData: object) => { on: Function, postMessage: Function, terminate: Function }} deps.spawnWorker
 * @param {() => object} deps.getWorkerData   current { walletAddress, cpuLimit, ... } for the worker
 * @param {{ info: Function, warn: Function, error: Function }} deps.logger
 * @param {(state: object) => void} deps.onChange       called after every state change
 * @param {(event: object) => void} [deps.onShare]      { kind, id, reason, code, blockCandidate }
 * @param {{ accepted: number, rejected: number }} [deps.initialCounts]  lifetime totals from disk
 * @param {(counts: object) => void} [deps.saveCounts]
 * @param {() => number} [deps.now]
 * @param {Function} [deps.setTimer]
 * @param {Function} [deps.clearTimer]
 * @returns {{ start(): {ok: boolean, error?: string}, stop(): void, restart(): void,
 *             getState(): object, isRunning(): boolean, dispose(): void }}
 */
function createMinerController(deps) {
    const {
        spawnWorker, getWorkerData, logger, onChange,
        onShare = () => {}, initialCounts, saveCounts = () => {},
        now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout,
    } = deps;

    let state = Object.freeze({ ...INITIAL_STATE, shares: sanitizeCounts(initialCounts) });
    let worker = null;
    let workerLog = logger; // where the words of the current worker (and of its pool) go
    let wanted = false; // the user wants mining to run
    let restartTimer = null;
    let recentCrashes = [];

    function setState(next) {
        if (next === state) return;
        state = Object.freeze(next);
        try {
            onChange(state);
        } catch (err) {
            logger.error('state_listener_failed', { error: err });
        }
    }

    function cancelRestart() {
        if (restartTimer) clearTimer(restartTimer);
        restartTimer = null;
    }

    function announceShare(event) {
        try {
            onShare(event);
        } catch (err) {
            logger.error('share_listener_failed', { error: err });
        }
    }

    // The session with this worker is over. A share still waiting for its
    // answer will never get one now: whoever was told "sent, waiting" (for a
    // possible block that is a notification on the desktop) is told so.
    function endSession(extra) {
        const pending = state.lastShare && state.lastShare.result === 'submitted' ? state.lastShare : null;
        const lastShare = pending ? Object.freeze({ ...pending, result: 'unknown', reason: 'stopped' }) : state.lastShare;
        setState({
            ...state, running: false, connection: 'idle', hashrate: 0, retryAt: null, notice: null, lastShare, ...extra,
        });
        if (!pending) return;
        logger.warn('share_unknown', { id: pending.id, reason: lastShare.reason, blockCandidate: pending.blockCandidate });
        announceShare({
            kind: 'unknown', id: pending.id, reason: lastShare.reason, code: null, blockCandidate: pending.blockCandidate,
        });
    }

    // Detach first, so late messages and the exit of this worker are ignored,
    // then ask it to close its socket and kill it if it does not comply.
    function releaseWorker(immediately) {
        if (!worker) return;
        const instance = worker;
        worker = null;
        if (immediately) {
            instance.terminate();
            return;
        }
        let exited = false;
        instance.on('exit', () => { exited = true; });
        try {
            instance.postMessage({ type: 'stop' });
        } catch (_) {
            exited = true;
            instance.terminate();
        }
        setTimer(() => {
            if (!exited) instance.terminate();
        }, STOP_GRACE_MS);
    }

    function fail(code, message) {
        wanted = false;
        cancelRestart();
        endSession({ phase: PHASE.ERROR, error: errorOf({ code, message }, now()) });
    }

    function handleMessage(message) {
        if (!message || typeof message !== 'object') return;
        logWorkerMessage(workerLog, message);
        const before = state;
        const next = applyWorkerMessage(state, message, now());
        if (message.type === 'fatal') {
            // Retrying cannot fix it (the worker has no address it can be paid at).
            wanted = false;
            cancelRestart();
            releaseWorker(true);
        }
        setState(next);
        if (next.shares !== before.shares) saveTotals(next.shares);
        // hasOwn: a type such as 'constructor' must not find an inherited member.
        const kind = Object.hasOwn(SHARE_EVENTS, message.type) ? SHARE_EVENTS[message.type] : null;
        if (kind) {
            announceShare({
                kind, id: message.id, reason: textOf(message.reason), code: finiteOr(message.code, null),
                blockCandidate: message.blockCandidate === true,
            });
        }
    }

    // The totals are kept on disk. A failure to write them must not cost the
    // share its place in the window or its notification.
    function saveTotals(shares) {
        try {
            saveCounts({ ...shares });
        } catch (err) {
            logger.error('share_totals_not_saved', { error: err });
        }
    }

    // There is no worker and mining is still wanted: the next one starts after
    // a wait that grows with every crash.
    function restartLater() {
        const time = now();
        recentCrashes = [...recentCrashes.filter((at) => time - at < CRASH_WINDOW_MS), time];
        // Too many in a row: a quick restart does not fix this. The next
        // attempt still comes, but only after a long wait, and the error phase
        // tells the user meanwhile.
        const looping = recentCrashes.length > MAX_CRASHES;
        const delay = looping ? CRASH_LOOP_WAIT_MS : RESTART_DELAYS_MS[recentCrashes.length - 1];
        if (looping) logger.error('worker_crash_loop', { crashes: recentCrashes.length, retryInMs: delay });
        endSession({
            phase: looping ? PHASE.ERROR : PHASE.CONNECTING,
            running: true,
            connection: 'restarting',
            retryAt: time + delay,
            error: looping ? errorOf({ code: 'WORKER_CRASHED' }, time) : state.error,
        });
        restartTimer = setTimer(() => {
            restartTimer = null;
            if (wanted && !worker) launch(true);
        }, delay);
    }

    function handleExit(code) {
        // stop(), dispose() and a fatal error all detach the worker first, so an
        // exit that arrives here is always one nobody asked for.
        logger.error('worker_exit', { code });
        restartLater();
    }

    // `unattended`: a restart by timer. Nobody is there to press Start again,
    // so a worker that cannot be created then counts as one more crash.
    function launch(unattended) {
        const workerData = getWorkerData();
        let instance;
        try {
            instance = spawnWorker(workerData);
        } catch (err) {
            logger.error('worker_start_failed', { error: err });
            if (unattended) restartLater();
            else fail('WORKER_START_FAILED', err && err.message);
            return { ok: false, error: 'WORKER_START_FAILED' };
        }
        worker = instance;
        workerLog = withoutAddress(logger, workerData.walletAddress);
        instance.on('message', (message) => {
            if (worker === instance) handleMessage(message);
        });
        instance.on('error', (err) => {
            if (worker === instance) logger.error('worker_error', { error: err });
        });
        instance.on('exit', (code) => {
            if (worker !== instance) return;
            worker = null;
            handleExit(code);
        });
        logger.info('miner_start', { wallet: maskAddress(workerData.walletAddress), cpuLimit: workerData.cpuLimit });
        setState({
            ...state, phase: PHASE.CONNECTING, running: true, connection: 'connecting',
            hashrate: 0, error: null, notice: null, retryAt: null,
        });
        return { ok: true };
    }

    function start() {
        if (worker) return { ok: true };
        cancelRestart();
        const blocker = startBlocker(getWorkerData());
        if (blocker) {
            fail(blocker, '');
            return { ok: false, error: blocker };
        }
        wanted = true;
        return launch(false);
    }

    function stop() {
        const wasActive = wanted || !!worker;
        wanted = false;
        cancelRestart();
        releaseWorker(false);
        if (wasActive) logger.info('miner_stop');
        endSession({ phase: PHASE.IDLE, error: null });
    }

    return {
        start,
        stop,
        /** Apply new settings: restart only if mining was wanted. */
        restart() {
            const wasWanted = wanted;
            stop();
            if (wasWanted) start();
        },
        getState: () => state,
        isRunning: () => wanted,
        /** For app shutdown: no grace period, no further state changes. */
        dispose() {
            wanted = false;
            cancelRestart();
            releaseWorker(true);
        },
    };
}

module.exports = {
    PHASE,
    INITIAL_STATE,
    RESTART_DELAYS_MS,
    MAX_CRASHES,
    CRASH_WINDOW_MS,
    CRASH_LOOP_WAIT_MS,
    STOP_GRACE_MS,
    applyWorkerMessage,
    createMinerController,
};
