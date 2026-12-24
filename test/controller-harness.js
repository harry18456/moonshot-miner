// Shared by the miner-*.test.js files: the messages a worker sends, and fakes
// for the worker thread, the clock and the timers, so a 60 s restart delay
// costs nothing and no socket is ever opened.
const assert = require('assert');
const { createMinerController } = require('../lib/miner-controller');

// The Bitcoin genesis address: valid, public, and nobody's wallet to lose.
const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const START = 1700000000000;

// A connection report, as the worker posts it.
const report = (state, details) => ({ type: 'state', state, ...details });
const MINING = report('mining', { difficulty: 1 });
// The pool refuses the sign-in: for the first time, and for the second time in a row.
const REFUSED = report('disconnected', { reason: 'sign-in refused', retryInMs: 60000, refusals: 1 });
const REFUSED_AGAIN = report('disconnected', { reason: 'sign-in refused', retryInMs: 300000, refusals: 2 });
const FATAL = { type: 'fatal', code: 'INVALID_WALLET', message: 'The wallet address is not a usable Bitcoin address' };
// The pool's work was refused again and again, with nothing hashed in between.
const STALLED = {
    type: 'error', code: 'PAYOUT_MISMATCH', message: 'The pool sent work that does not pay your wallet address', percent: 85, lasting: true,
};
// One message of every kind the worker sends (see miner.worker.js).
const EVERY_MESSAGE = [
    report('connecting', { host: 'stratum.ckpool.org', port: 3333 }), report('connected'), report('authorized'), MINING,
    report('disconnected', { reason: 'network error', retryInMs: 5000 }), REFUSED, REFUSED_AGAIN,
    { type: 'difficulty', difficulty: 0.5 }, { type: 'hashrate', hashrate: 27100 },
    { type: 'share_submitted', id: 100, jobId: 'a1', blockCandidate: false, shareDifficulty: 1.5 },
    { type: 'share_accepted', id: 100, blockCandidate: false, elapsedMs: 80 },
    { type: 'share_rejected', id: 101, blockCandidate: false, elapsedMs: 80, reason: 'Above target', code: 23 },
    { type: 'share_unknown', id: 102, reason: 'timeout', blockCandidate: false },
    { type: 'error', code: 'SOCKET', message: 'read ECONNRESET', errno: 'ECONNRESET' }, STALLED,
    { type: 'notice', message: 'Pool maintenance at noon' }, FATAL,
];

// --- Fakes ------------------------------------------------------------------

// Stand-in for worker_threads.Worker. It records what the controller does to
// it, and emit() plays the thread: its messages, its errors and its exit.
function createFakeWorker(workerData) {
    const listeners = {};
    const worker = {
        workerData, posted: [], terminations: 0, exited: false, killedAfterExit: false, unreachable: false,
        on(event, listener) {
            listeners[event] = [...(listeners[event] || []), listener];
        },
        postMessage(message) {
            if (worker.unreachable) throw new Error('the worker is gone');
            worker.posted.push(message);
        },
        terminate() {
            worker.killedAfterExit = worker.killedAfterExit || worker.exited;
            worker.terminations += 1;
        },
        emit(event, value) {
            // As with a real EventEmitter, an 'error' nobody listens for is thrown.
            if (event === 'error' && !listeners.error) throw value;
            worker.exited = worker.exited || event === 'exit';
            (listeners[event] || []).forEach((listener) => listener(value));
        },
    };
    return worker;
}

// Clock and timers in one fake, so "after 5 s" in a test is exactly 5 s for
// the controller. advance() fires what falls due, in order, each at its own time.
function createFakeClock() {
    let time = START;
    const timers = [];
    const waiting = () => timers.filter((timer) => timer.state === 'waiting');
    return {
        now: () => time,
        waiting,
        setTimer(callback, delay) {
            timers.push({ callback, delay, due: time + delay, state: 'waiting' });
            return timers.at(-1);
        },
        clearTimer(timer) {
            if (timer && timer.state === 'waiting') timer.state = 'cancelled';
        },
        advance(ms) {
            const end = time + ms;
            for (;;) {
                const next = waiting().filter((timer) => timer.due <= end).sort((a, b) => a.due - b.due)[0];
                if (!next) break;
                time = next.due;
                next.state = 'fired';
                next.callback();
            }
            time = end;
        },
    };
}

// A controller wired to fakes. Everything it does to the outside world ends
// up in one of these lists.
function createHarness(overrides = {}) {
    const clock = createFakeClock();
    const miner = {
        clock, workers: [], changes: [], shares: [], saved: [], log: [], spawnError: null,
        workerData: { walletAddress: WALLET, cpuLimit: 50 },
    };
    const logAs = (level) => (event, fields) => { miner.log.push({ level, event, fields }); };
    miner.controller = createMinerController({
        spawnWorker(workerData) {
            if (miner.spawnError) throw miner.spawnError;
            miner.workers.push(createFakeWorker(workerData));
            return miner.workers.at(-1);
        },
        getWorkerData: () => miner.workerData,
        logger: { info: logAs('info'), warn: logAs('warn'), error: logAs('error') },
        onChange: (state) => { miner.changes.push(state); },
        onShare: (event) => { miner.shares.push(event); },
        saveCounts: (counts) => { miner.saved.push(counts); },
        now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
        ...overrides,
    });
    miner.state = () => miner.controller.getState();
    return miner;
}

// Start and take the session to steady mining, with the messages the real
// worker sends on the way there. Returns the new worker.
function startMining(miner) {
    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    const worker = miner.workers.at(-1);
    [EVERY_MESSAGE[0], report('connected'), { type: 'difficulty', difficulty: 1 }, report('authorized'), MINING,
        { type: 'hashrate', hashrate: 27100 }].forEach((message) => worker.emit('message', message));
    return worker;
}

const crash = (miner) => miner.workers.at(-1).emit('exit', 1);

function assertFields(actual, expected, label = '') {
    for (const [key, value] of Object.entries(expected)) assert.deepStrictEqual(actual[key], value, `${label} ${key}`.trim());
}

// Log entries of one level that carry the given error object.
const loggedWith = (miner, level, error) => miner.log
    .filter((entry) => entry.level === level && Object.values(entry.fields || {}).includes(error));

// Still under the controller's care: not asked to stop, not killed, not gone.
const isLive = (worker) => !worker.exited && worker.terminations === 0 && worker.posted.length === 0;

module.exports = {
    WALLET, START, report, MINING, REFUSED, REFUSED_AGAIN, FATAL, STALLED, EVERY_MESSAGE,
    createFakeWorker, createFakeClock, createHarness, startMining, crash, assertFields, loggedWith, isLive,
};
