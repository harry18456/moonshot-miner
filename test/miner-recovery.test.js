// Behavioural tests for the controller in lib/miner-controller.js: a worker that
// ends without being asked to. The restarts, their growing waits, the long wait
// after too many crashes, a restart that cannot create the worker, and a sign-in
// that the pool refuses. (The rest of a worker's life is in
// miner-controller.test.js.) The fakes are in test/controller-harness.js.
const assert = require('assert');
const {
    PHASE, RESTART_DELAYS_MS, MAX_CRASHES, CRASH_WINDOW_MS, CRASH_LOOP_WAIT_MS,
} = require('../lib/miner-controller');
const {
    WALLET, START, MINING, REFUSED, REFUSED_AGAIN, createHarness, startMining, crash, assertFields, loggedWith,
    isLive,
} = require('./controller-harness');
const { runCases } = require('./run-cases');

// --- Controller: crashes ----------------------------------------------------

function anUnexpectedExitSchedulesARestart() {
    const miner = createHarness();
    const worker = startMining(miner);
    // The 'error' event comes before the exit of a crashing thread. With nobody
    // listening, Node would throw it in the main process.
    const [mining, failure] = [miner.state(), new Error('boom')];
    assert.doesNotThrow(() => worker.emit('error', failure));
    assert.strictEqual(loggedWith(miner, 'error', failure).length, 1);
    assert.strictEqual(miner.state(), mining, 'the exit that follows decides what happens');

    miner.clock.advance(250);
    worker.emit('exit', 134);
    // "See the log folder", the final error says: the crash has to be in there.
    assert.ok(miner.log.some((entry) => entry.level === 'error' && JSON.stringify(entry).includes('134')), 'no trace of the exit code');
    assertFields(miner.state(), {
        phase: PHASE.CONNECTING, running: true, connection: 'restarting', hashrate: 0, retryAt: START + 250 + RESTART_DELAYS_MS[0],
    });
    assert.strictEqual(miner.controller.isRunning(), true, 'mining is still what the user wants');
    assert.strictEqual(worker.terminations, 0, 'there is nothing left to kill');

    // The settings in force when it restarts are the ones that count.
    miner.workerData = { walletAddress: WALLET, cpuLimit: 20 };
    miner.clock.advance(RESTART_DELAYS_MS[0] - 1);
    assert.strictEqual(miner.workers.length, 1, 'not before the delay is over');
    miner.clock.advance(1);
    assert.strictEqual(miner.workers.length, 2);
    assert.deepStrictEqual(miner.workers[1].workerData, { walletAddress: WALLET, cpuLimit: 20 });
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, connection: 'connecting', retryAt: null });
    // The new worker is the one that is listened to now.
    miner.workers[1].emit('message', MINING);
    assert.strictEqual(miner.state().phase, PHASE.MINING);
    miner.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(miner.workers.length, 2, 'one restart per crash');

    // A thread that ends by itself with code 0 was still not asked to.
    const quiet = createHarness();
    startMining(quiet).emit('exit', 0);
    assertFields(quiet.state(), { phase: PHASE.CONNECTING, running: true, connection: 'restarting' });
}

function crashesBackOffAndThenWaitMuchLonger() {
    const miner = createHarness();
    miner.controller.start();
    RESTART_DELAYS_MS.forEach((delay, index) => {
        const crashedAt = miner.clock.now();
        crash(miner);
        assertFields(miner.state(), { phase: PHASE.CONNECTING, connection: 'restarting', retryAt: crashedAt + delay },
            `crash ${index + 1}`);
        miner.clock.advance(delay - 1);
        assert.strictEqual(miner.workers.length, index + 1, `crash ${index + 1}: not before ${delay} ms`);
        miner.clock.advance(1);
        assert.strictEqual(miner.workers.length, index + 2, `crash ${index + 1}: restarted after ${delay} ms`);
    });

    // One crash more than MAX_CRASHES inside the window: a quick restart does
    // not fix this. The error phase says so. Mining is still wanted, so the
    // next attempt comes, a long while later.
    miner.clock.advance(777);
    crash(miner);
    const crashedAt = miner.clock.now();
    const state = miner.state();
    assertFields(state, {
        phase: PHASE.ERROR, running: true, connection: 'restarting', hashrate: 0, retryAt: crashedAt + CRASH_LOOP_WAIT_MS,
    });
    assertFields(state.error, { code: 'WORKER_CRASHED', at: crashedAt });
    assert.strictEqual(miner.controller.isRunning(), true);
    assert.deepStrictEqual(miner.clock.waiting().map((timer) => timer.delay), [CRASH_LOOP_WAIT_MS]);
    assert.deepStrictEqual(miner.log.filter((entry) => entry.event === 'worker_crash_loop'), [{
        level: 'error', event: 'worker_crash_loop', fields: { crashes: MAX_CRASHES + 1, retryInMs: CRASH_LOOP_WAIT_MS },
    }]);
    miner.clock.advance(CRASH_LOOP_WAIT_MS - 1);
    assert.strictEqual(miner.workers.length, MAX_CRASHES + 1, 'not before the long wait is over');
    assert.strictEqual(miner.state(), state);
    miner.clock.advance(1);
    assert.strictEqual(miner.workers.length, MAX_CRASHES + 2);
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, connection: 'connecting', error: null, retryAt: null });
    // The crashes before the wait are forgotten: the next one is a first one again.
    const again = miner.clock.now();
    crash(miner);
    assertFields(miner.state(), { phase: PHASE.CONNECTING, connection: 'restarting', retryAt: again + RESTART_DELAYS_MS[0] });

    // The long wait ends like any other when the user stops, or starts by hand.
    for (const [action, workers, phase] of [['stop', 0, PHASE.IDLE], ['start', 1, PHASE.CONNECTING]]) {
        const waiting = createHarness();
        waiting.controller.start();
        for (let count = 0; count <= MAX_CRASHES; count++) {
            crash(waiting);
            if (count < MAX_CRASHES) waiting.clock.advance(RESTART_DELAYS_MS[count]);
        }
        assertFields(waiting.state(), { phase: PHASE.ERROR, running: true }, `premise for ${action}`);
        waiting.controller[action]();
        assertFields(waiting.state(), { phase, error: null, retryAt: null }, action);
        waiting.clock.advance(CRASH_LOOP_WAIT_MS * 2);
        assert.strictEqual(waiting.workers.length, MAX_CRASHES + 1 + workers, `${action}: the pending attempt was cancelled`);
    }
}

// The pool refuses the sign-in. That is the worker's to retry: the controller
// neither kills it nor replaces it, and shows what the worker reports.
function aRefusedSignInIsLeftToTheWorker() {
    const miner = createHarness();
    const worker = startMining(miner);
    worker.emit('message', { type: 'error', code: 'AUTH_FAILED', message: 'Invalid bitcoin address' });
    worker.emit('message', REFUSED);
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, connection: 'refused', retryAt: START + 60000 });
    worker.emit('message', REFUSED_AGAIN);
    assertFields(miner.state(), { phase: PHASE.ERROR, running: true, connection: 'refused', retryAt: START + 300000 });
    assert.strictEqual(miner.state().error.code, 'AUTH_FAILED');
    assert.deepStrictEqual([isLive(worker), miner.workers.length, miner.controller.isRunning()], [true, 1, true]);
    assert.deepStrictEqual(miner.clock.waiting(), [], 'the wait is the worker\'s own');
    const refusals = miner.log.filter((entry) => entry.event === 'pool_disconnected').map((entry) => entry.fields.refusals);
    assert.deepStrictEqual(refusals, [1, 2], 'the log counts them');

    // The pool takes the address after all: the trouble is over.
    worker.emit('message', MINING);
    assertFields(miner.state(), { phase: PHASE.MINING, running: true, error: null, retryAt: null });
    // The way out of the wait is the Stop button, as in any running session.
    worker.emit('message', REFUSED_AGAIN);
    miner.controller.stop();
    assertFields(miner.state(), { phase: PHASE.IDLE, running: false, connection: 'idle', error: null, retryAt: null });
    assert.deepStrictEqual(worker.posted, [{ type: 'stop' }]);
}

function oldCrashesAreForgotten() {
    const miner = createHarness();
    miner.controller.start();
    const delayAfterCrash = () => {
        const crashedAt = miner.clock.now();
        crash(miner);
        return miner.state().retryAt - crashedAt;
    };
    assert.strictEqual(delayAfterCrash(), RESTART_DELAYS_MS[0]);
    // One millisecond before the first crash leaves the window: this is number two.
    miner.clock.advance(CRASH_WINDOW_MS - 1);
    assert.strictEqual(delayAfterCrash(), RESTART_DELAYS_MS[1]);
    // Long after both: the count starts again from one.
    miner.clock.advance(CRASH_WINDOW_MS + RESTART_DELAYS_MS[1] + 1);
    assert.strictEqual(delayAfterCrash(), RESTART_DELAYS_MS[0]);
    // Only time forgets a crash: Stop and Start by hand, or saving new settings,
    // do not turn a worker that keeps falling over into a fresh one.
    miner.controller.stop();
    miner.controller.start();
    assert.strictEqual(delayAfterCrash(), RESTART_DELAYS_MS[1]);
    miner.controller.restart();
    assert.strictEqual(delayAfterCrash(), RESTART_DELAYS_MS[2]);
}

function theWaitForARestartCanBeEndedByHand() {
    const stopped = createHarness();
    startMining(stopped);
    crash(stopped);
    stopped.controller.stop();
    assertFields(stopped.state(), { phase: PHASE.IDLE, running: false, connection: 'idle', retryAt: null });
    assert.deepStrictEqual(stopped.clock.waiting(), [], 'the restart timer is cancelled, not merely ignored');
    stopped.clock.advance(CRASH_WINDOW_MS);
    assert.deepStrictEqual([stopped.workers.length, stopped.state().phase], [1, PHASE.IDLE]);

    // Start or restart() during the wait: one worker now, none later.
    for (const act of [(miner) => assert.deepStrictEqual(miner.controller.start(), { ok: true }), (miner) => miner.controller.restart()]) {
        const miner = createHarness();
        startMining(miner);
        crash(miner);
        act(miner);
        assert.strictEqual(miner.workers.length, 2);
        assert.deepStrictEqual(miner.clock.waiting(), [], 'the restart that was pending is cancelled');
        assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, connection: 'connecting', retryAt: null });
        miner.clock.advance(CRASH_WINDOW_MS);
        assert.strictEqual(miner.workers.length, 2, 'the restart that was pending must not add a second worker');
        assert.strictEqual(isLive(miner.workers[1]), true);
    }
}

// Nobody pressed Start for a restart after a crash, so nobody is there to
// press it again: a worker that cannot be created then is one more crash.
function aRestartThatCannotCreateTheWorkerIsTriedAgain() {
    const miner = createHarness();
    startMining(miner);
    crash(miner);
    miner.spawnError = new Error('out of threads');
    assert.doesNotThrow(() => miner.clock.advance(RESTART_DELAYS_MS[0]));
    assertFields(miner.state(), {
        phase: PHASE.CONNECTING, running: true, connection: 'restarting', retryAt: miner.clock.now() + RESTART_DELAYS_MS[1],
    });
    assert.strictEqual(miner.controller.isRunning(), true, 'mining is still wanted');
    assert.strictEqual(loggedWith(miner, 'error', miner.spawnError).length, 1, 'the log says why');
    miner.spawnError = null;
    miner.clock.advance(RESTART_DELAYS_MS[1]);
    assert.strictEqual(miner.workers.length, 2, 'the next attempt comes by itself');
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, connection: 'connecting', retryAt: null });
    assert.strictEqual(isLive(miner.workers[1]), true);

    // A worker that can never be created ends in the long wait, like one that
    // keeps crashing, and mining comes back when it can be created again.
    const stuck = createHarness();
    startMining(stuck);
    crash(stuck);
    stuck.spawnError = new Error('out of threads');
    stuck.clock.advance(RESTART_DELAYS_MS.reduce((sum, delay) => sum + delay, 0));
    assertFields(stuck.state(), {
        phase: PHASE.ERROR, running: true, connection: 'restarting', retryAt: stuck.clock.now() + CRASH_LOOP_WAIT_MS,
    });
    assert.deepStrictEqual([stuck.state().error.code, stuck.workers.length], ['WORKER_CRASHED', 1]);
    stuck.clock.advance(CRASH_LOOP_WAIT_MS - 1);
    assert.strictEqual(stuck.state().phase, PHASE.ERROR, 'and it keeps trying after every long wait');
    stuck.spawnError = null;
    stuck.clock.advance(CRASH_LOOP_WAIT_MS + 1);
    assert.strictEqual(stuck.workers.length, 2);
    assertFields(stuck.state(), { phase: PHASE.CONNECTING, running: true, connection: 'connecting', error: null });

    // Stopped by hand during such a wait, it stays stopped.
    const stopped = createHarness();
    startMining(stopped);
    crash(stopped);
    stopped.spawnError = new Error('out of threads');
    stopped.clock.advance(RESTART_DELAYS_MS[0]);
    stopped.controller.stop();
    stopped.spawnError = null;
    stopped.clock.advance(CRASH_LOOP_WAIT_MS);
    assert.deepStrictEqual([stopped.workers.length, stopped.state().phase], [1, PHASE.IDLE]);
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    anUnexpectedExitSchedulesARestart, crashesBackOffAndThenWaitMuchLonger, oldCrashesAreForgotten,
    theWaitForARestartCanBeEndedByHand, aRefusedSignInIsLeftToTheWorker,
    aRestartThatCannotCreateTheWorkerIsTriedAgain,
];

module.exports = function run() {
    runCases('miner-recovery', CASES,
        'restarts, growing waits, the long wait, old crashes, a wait ended by hand, refused sign-in, no worker for a restart');
};
