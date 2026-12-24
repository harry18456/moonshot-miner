// Behavioural tests for the controller in lib/miner-controller.js, which owns
// the worker's life. (Its reducer has a file of its own: miner-reducer.test.js;
// so has a worker that ends without being asked to: miner-recovery.test.js.)
// A fake worker, a fake clock and fake timers stand in for the thread and for
// time (test/controller-harness.js).
const assert = require('assert');
const {
    PHASE, INITIAL_STATE, RESTART_DELAYS_MS, MAX_CRASHES, CRASH_WINDOW_MS, CRASH_LOOP_WAIT_MS, STOP_GRACE_MS,
    createMinerController,
} = require('../lib/miner-controller');
const { sanitizeText } = require('../lib/stratum-protocol');
const {
    WALLET, START, report, MINING, FATAL, EVERY_MESSAGE, createFakeWorker, createHarness, startMining, crash,
    assertFields, loggedWith, isLive,
} = require('./controller-harness');
const { runCases } = require('./run-cases');

// --- Controller: start (a refused start is in miner-reducer.test.js) ---------

function startSpawnsExactlyOneWorker() {
    const miner = createHarness();
    miner.workerData = { walletAddress: WALLET, cpuLimit: 80, appVersion: '9.9.9', pool: null };
    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    assert.strictEqual(miner.workers.length, 1);
    assert.deepStrictEqual(miner.workers[0].workerData, { walletAddress: WALLET, cpuLimit: 80, appVersion: '9.9.9', pool: null });
    assert.deepStrictEqual(miner.workers[0].posted, [], 'a fresh worker needs no instructions');
    assertFields(miner.state(),
        { phase: PHASE.CONNECTING, running: true, connection: 'connecting', hashrate: 0, error: null, retryAt: null });
    assert.strictEqual(miner.controller.isRunning(), true);
    assert.deepStrictEqual(miner.changes, [miner.state()]);

    // Asking again while it runs is granted without doing anything, even when
    // the settings were emptied behind its back.
    const before = miner.state();
    miner.workerData = { walletAddress: '' };
    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    assert.strictEqual(miner.workers.length, 1);
    assert.deepStrictEqual(miner.state(), before, 'the session in progress is not disturbed');
}

function listenersCountsAndClockAreOptional() {
    const worker = createFakeWorker();
    let walletAddress = '';
    const controller = createMinerController({
        spawnWorker: () => worker, getWorkerData: () => ({ walletAddress }), logger: { info() {}, warn() {}, error() {} }, onChange() {},
    });
    const before = Date.now();
    controller.start();
    const { at } = controller.getState().error;
    assert.ok(at >= before && at <= Date.now(), 'without an injected clock the system clock is used');
    walletAddress = WALLET;
    assert.deepStrictEqual(controller.start(), { ok: true });
    assert.doesNotThrow(() => worker.emit('message', { type: 'share_accepted', id: 100 }));
    assert.strictEqual(controller.getState().shares.accepted, 1);
    // dispose() has no grace period, so no real timer is ever created here.
    controller.dispose();
    assert.strictEqual(worker.terminations, 1);
}

// --- Controller: messages, listeners, shares ---------------------------------

function workerMessagesDriveTheState() {
    const inside = [];
    const miner = createHarness({
        // A listener may ask for the state: it must already be the new one.
        onChange: (state) => { inside.push(miner.controller.getState() === state); miner.changes.push(state); },
    });
    const initial = miner.state();
    miner.controller.start();
    const session = [
        [report('connecting', { host: 'stratum.ckpool.org', port: 3333 }), { phase: PHASE.CONNECTING, connection: 'connecting' }],
        [{ type: 'hashrate', hashrate: 5000 }, null], // not mining yet: nothing to show
        [report('mining', { difficulty: 0.001 }), { phase: PHASE.MINING, connection: 'mining', difficulty: 0.001, hashrate: 0 }],
        [{ type: 'hashrate', hashrate: 27100 }, { phase: PHASE.MINING, hashrate: 27100 }],
        // Nothing in these, including type names that every object inherits and
        // that must not be taken for one of the four share messages.
        ...[null, undefined, 'state', 42, [], {}, { type: 'stopped' }, { type: 'nonsense' }, { type: 'state' }, report('paused'),
            { type: 'constructor' }, { type: 'toString' }, { type: '__proto__' }].map((junk) => [junk, null]),
        [{ type: 'error', code: 'SOCKET', message: 'read ECONNRESET' }, { phase: PHASE.MINING }],
        [report('disconnected', { retryInMs: 5000 }),
            { phase: PHASE.CONNECTING, connection: 'disconnected', hashrate: 0, retryAt: START + 5000 }],
        [{ type: 'hashrate', hashrate: 5000 }, null], // a late figure from the old connection
    ];
    for (const [message, expected] of session) {
        const label = String(JSON.stringify(message));
        const [before, changes] = [miner.state(), miner.changes.length];
        assert.doesNotThrow(() => miner.workers[0].emit('message', message), label);
        if (expected === null) {
            assert.strictEqual(miner.state(), before, `${label} says nothing new`);
            assert.strictEqual(miner.changes.length, changes, `${label}: no notification without a change`);
        } else {
            assertFields(miner.state(), { ...expected, running: true }, label);
            assert.strictEqual(miner.changes.length, changes + 1, `${label}: one notification per change`);
        }
    }
    assert.ok(inside.length > 0 && inside.every(Boolean), 'getState() inside the listener gives the new state');
    assert.deepStrictEqual([miner.shares, miner.saved], [[], []], 'none of this is about shares');

    // Every state is a frozen snapshot of its own: what was handed out earlier
    // still says what was true at the time.
    const seen = [initial, ...miner.changes];
    assert.ok(seen.every((state) => Object.isFrozen(state)) && new Set(seen).size === seen.length);
    assert.deepStrictEqual(initial, INITIAL_STATE);
    assertFields(miner.changes[0], { phase: PHASE.CONNECTING, running: true, hashrate: 0, difficulty: null });
}

function sharesAreCountedSavedAndAnnounced() {
    const announced = [];
    const miner = createHarness({
        initialCounts: { accepted: 3, rejected: 1 },
        // Kept with each event: what the state says about that share at that moment.
        onShare: (event) => { announced.push([event, miner.state().lastShare.result]); },
    });
    const worker = startMining(miner);
    const steps = [
        // [message, event, totals afterwards, saves so far]: nothing is saved until the pool answers.
        [{ type: 'share_submitted', id: 100, jobId: 'a1', blockCandidate: false, shareDifficulty: 1.5 },
            { kind: 'submitted', id: 100, reason: '', code: null, blockCandidate: false }, [3, 1], 0],
        [{ type: 'share_accepted', id: 100, blockCandidate: false, elapsedMs: 80 },
            { kind: 'accepted', id: 100, reason: '', code: null, blockCandidate: false }, [4, 1], 1],
        // The pool's code says why in a way this app can put into its own words.
        [{ type: 'share_rejected', id: 101, blockCandidate: false, elapsedMs: 80, reason: 'Above target', code: 23 },
            { kind: 'rejected', id: 101, reason: 'Above target', code: 23, blockCandidate: false }, [4, 2], 2],
        // An unanswered share changes no total.
        [{ type: 'share_unknown', id: 102, reason: 'timeout', blockCandidate: true },
            { kind: 'unknown', id: 102, reason: 'timeout', code: null, blockCandidate: true }, [4, 2], 2],
        // A message without the optional fields still makes a complete event.
        [{ type: 'share_accepted', id: 103 }, { kind: 'accepted', id: 103, reason: '', code: null, blockCandidate: false }, [5, 2], 3],
    ];
    steps.forEach(([message, event, [accepted, rejected], saves], index) => {
        worker.emit('message', message);
        // One event per message, and not before the state knows about the share:
        // a listener that looks at the state must not find it a step behind.
        assert.deepStrictEqual(announced.slice(index), [[event, event.kind]], message.type);
        assert.deepStrictEqual(miner.state().shares, { accepted, rejected }, message.type);
        assert.strictEqual(miner.saved.length, saves, `${message.type}: number of saves`);
        if (saves > 0) assert.deepStrictEqual(miner.saved.at(-1), { accepted, rejected }, `${message.type}: the new totals are saved`);
    });
    assert.deepStrictEqual(miner.state().lastShare,
        { result: 'accepted', id: 103, at: START, reason: '', code: null, blockCandidate: false });

    // What was given to saveCounts is the caller's to keep: writing to it must
    // not reach the totals in here.
    miner.saved.at(-1).accepted = 999;
    assert.strictEqual(miner.state().shares.accepted, 5);
    // The totals are lifetime figures: they survive a stop.
    miner.controller.stop();
    assert.deepStrictEqual(miner.state().shares, { accepted: 5, rejected: 2 });
}

function throwingListenersAreLoggedAndSurvived() {
    const [stateBug, shareBug] = [new Error('state listener bug'), new Error('share listener bug')];
    const miner = createHarness({ onChange() { throw stateBug; }, onShare() { throw shareBug; } });

    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    const worker = miner.workers[0];
    for (const message of [MINING, { type: 'share_accepted', id: 100 }, { type: 'share_rejected', id: 101, reason: 'Stale' }]) {
        assert.doesNotThrow(() => worker.emit('message', message), message.type);
    }
    assertFields(miner.state(), { phase: PHASE.MINING, running: true, shares: { accepted: 1, rejected: 1 } });
    assert.deepStrictEqual(miner.saved, [{ accepted: 1, rejected: 0 }, { accepted: 1, rejected: 1 }], 'the totals are still saved');
    assert.strictEqual(loggedWith(miner, 'error', stateBug).length, 4, 'every failed notification is in the log');
    assert.strictEqual(loggedWith(miner, 'error', shareBug).length, 2);

    // The life cycle goes on as well: a crash is still followed by a restart,
    // and a stop still stops.
    assert.doesNotThrow(() => worker.emit('exit', 1));
    miner.clock.advance(RESTART_DELAYS_MS[0]);
    assert.strictEqual(miner.workers.length, 2);
    assert.doesNotThrow(() => miner.controller.stop());
    assert.deepStrictEqual(miner.workers[1].posted, [{ type: 'stop' }]);
    assert.strictEqual(miner.state().phase, PHASE.IDLE);
}

// --- Controller: stop -------------------------------------------------------

function stopAsksTheWorkerToStopAndLetsGoOfIt() {
    const miner = createHarness();
    const worker = startMining(miner);
    worker.emit('message', { type: 'notice', message: 'Pool maintenance at noon' });
    worker.emit('message', { type: 'error', code: 'PROTOCOL', message: 'not JSON' });
    const announced = miner.changes.length;
    miner.controller.stop();

    assert.deepStrictEqual(worker.posted, [{ type: 'stop' }]);
    assert.strictEqual(worker.terminations, 0, 'it gets time to close its socket');
    const state = miner.state();
    assertFields(state, { phase: PHASE.IDLE, running: false, connection: 'idle', hashrate: 0, error: null, notice: null, retryAt: null });
    assert.strictEqual(miner.controller.isRunning(), false);
    assert.deepStrictEqual(miner.changes.slice(announced), [state], 'the window is told, and told once');

    // Whatever the old thread still says or does no longer counts.
    for (const message of EVERY_MESSAGE) worker.emit('message', message);
    worker.emit('error', new Error('late failure'));
    worker.emit('exit', 0);
    miner.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(miner.state(), state);
    assert.deepStrictEqual([miner.shares, miner.saved], [[], []]);
    assert.strictEqual(miner.workers.length, 1, 'its exit is not a crash: nothing is restarted');
    assert.deepStrictEqual(worker.posted, [{ type: 'stop' }], 'and it is asked only once');

    // With nothing running there is nothing to do, and no timer to set.
    const idle = createHarness();
    assert.doesNotThrow(() => idle.controller.stop());
    assert.deepStrictEqual(idle.state(), INITIAL_STATE);
    assert.deepStrictEqual(idle.clock.waiting(), []);
}

function stopKillsOnlyAWorkerThatDoesNotLeave() {
    const stubborn = createHarness();
    const stuck = startMining(stubborn);
    stubborn.controller.stop();
    stubborn.clock.advance(STOP_GRACE_MS - 1);
    assert.strictEqual(stuck.terminations, 0, 'the grace period is not over');
    stubborn.clock.advance(1);
    assert.strictEqual(stuck.terminations, 1);
    stubborn.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(stuck.terminations, 1, 'once is enough');

    const polite = createHarness();
    const gone = startMining(polite);
    polite.controller.stop();
    polite.clock.advance(STOP_GRACE_MS - 1);
    gone.emit('exit', 0);
    polite.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(gone.terminations, 0, 'a worker that left by itself is left alone');

    // A worker that died a moment ago cannot be asked for anything.
    const broken = createHarness();
    const dead = startMining(broken);
    dead.unreachable = true;
    assert.doesNotThrow(() => broken.controller.stop());
    assertFields(broken.state(), { phase: PHASE.IDLE, running: false });
    assert.strictEqual(dead.terminations, 1, 'killed at once: asking is not possible');
    broken.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(dead.terminations, 1, 'and not again when the grace period ends');
}

// Its answer will never be read now: saying "waiting" for ever would be wrong.
function aShareStillWaitingBecomesUnknown() {
    const gaveUp = { kind: 'unknown', id: 100, reason: 'stopped', code: null, blockCandidate: true };
    // The third way to lose a worker: the crash that is one too many.
    const lastCrash = (miner) => {
        const pending = miner.state().lastShare;
        for (let count = 1; count <= MAX_CRASHES; count++) {
            crash(miner);
            miner.clock.advance(RESTART_DELAYS_MS[count - 1]);
        }
        miner.workers.at(-1).emit('message', { type: 'share_submitted', id: pending.id, blockCandidate: pending.blockCandidate });
        crash(miner);
        assert.strictEqual(miner.state().phase, PHASE.ERROR, 'premise: the controller gave up');
    };
    for (const end of [(miner) => miner.controller.stop(), crash, lastCrash]) {
        const announced = [];
        const miner = createHarness({ onShare: (event) => { announced.push([event, miner.state().lastShare.result]); } });
        startMining(miner).emit('message', { type: 'share_submitted', id: 100, blockCandidate: true });
        miner.clock.advance(500);
        end(miner);
        assertFields(miner.state().lastShare, { result: 'unknown', id: 100, reason: 'stopped', blockCandidate: true });
        // Whoever was told "sent, waiting for the answer" is told that no
        // answer will come, and finds the state already saying so. For a
        // possible block that first message is a notification on the desktop.
        assert.deepStrictEqual(announced.at(-1), [gaveUp, 'unknown'], end.name);
        const lost = miner.log.filter((entry) => entry.event === 'share_unknown').at(-1);
        assert.ok(lost, 'the log says what became of the share');
        assert.strictEqual(lost.level, 'warn');
        assertFields(lost.fields, { id: 100, reason: 'stopped', blockCandidate: true });
    }
    // The stop itself is still one change of state, announced before the share.
    const miner = createHarness();
    startMining(miner).emit('message', { type: 'share_submitted', id: 100, blockCandidate: true });
    const [changes, told] = [miner.changes.length, miner.shares.length];
    miner.controller.stop();
    assert.strictEqual(miner.changes.length, changes + 1);
    assert.deepStrictEqual(miner.shares.slice(told), [gaveUp]);

    // A share that was answered keeps its answer and is not announced again.
    for (const message of EVERY_MESSAGE.filter((each) => /accepted|rejected|unknown/.test(each.type))) {
        const answeredMiner = createHarness();
        startMining(answeredMiner).emit('message', message);
        const answered = answeredMiner.state().lastShare;
        const before = answeredMiner.shares.length;
        answeredMiner.controller.stop();
        assert.deepStrictEqual(answeredMiner.state().lastShare, answered, message.type);
        assert.strictEqual(answeredMiner.shares.length, before, message.type);
    }
}

// The totals are written to disk. If that fails, the share is still a share.
function aFailedSaveOfTheTotalsIsLoggedAndSurvived() {
    const diskFull = new Error('disk full');
    const miner = createHarness({ saveCounts() { throw diskFull; } });
    const worker = startMining(miner);
    assert.doesNotThrow(() => worker.emit('message', { type: 'share_accepted', id: 100 }));
    assert.deepStrictEqual(miner.state().shares, { accepted: 1, rejected: 0 }, 'the total in memory is right');
    assert.deepStrictEqual(miner.shares, [{ kind: 'accepted', id: 100, reason: '', code: null, blockCandidate: false }],
        'the share is announced');
    assert.strictEqual(loggedWith(miner, 'error', diskFull).length, 1);
    assert.doesNotThrow(() => worker.emit('message', { type: 'share_rejected', id: 101, reason: 'Stale' }));
    assert.deepStrictEqual(miner.state().shares, { accepted: 1, rejected: 1 });
    assert.strictEqual(miner.shares.length, 2);
}

// Every listener gets the same state object: none of them may be able to
// change what the others see, at any depth and at any point of a session.
function nobodyCanWriteToTheState() {
    const miner = createHarness({ initialCounts: { accepted: 1, rejected: 0 } });
    const assertFrozen = (label) => {
        const state = miner.state();
        for (const [name, part] of [['state', state], ['shares', state.shares], ['lastShare', state.lastShare], ['error', state.error]]) {
            if (part !== null) assert.ok(Object.isFrozen(part), `${label}: ${name}`);
        }
    };
    assertFrozen('before the start');
    const worker = startMining(miner);
    for (const message of EVERY_MESSAGE.filter((each) => each.type !== 'fatal')) {
        worker.emit('message', message);
        assertFrozen(message.type);
    }
    worker.emit('message', { type: 'share_submitted', id: 9 });
    miner.controller.stop();
    assert.strictEqual(miner.state().lastShare.result, 'unknown');
    assertFrozen('after a stop');
    startMining(miner).emit('message', FATAL);
    assertFrozen('after a fatal error');
    miner.spawnError = new Error('no threads left');
    assert.strictEqual(miner.controller.start().ok, false);
    assertFrozen('after a failed start');
}

// --- Controller: fatal errors, restart(), dispose() ---------------------------

function aFatalMessageEndsTheSession() {
    const miner = createHarness();
    const worker = startMining(miner);
    worker.emit('message', { type: 'notice', message: 'Pool maintenance at noon' });
    miner.clock.advance(100);
    worker.emit('message', FATAL);

    const state = miner.state();
    assertFields(state, {
        phase: PHASE.ERROR, running: false, connection: 'idle', hashrate: 0, retryAt: null,
        error: { code: 'INVALID_WALLET', message: FATAL.message, percent: null, at: START + 100 },
    });
    assert.strictEqual(miner.controller.isRunning(), false);
    assert.strictEqual(worker.terminations, 1, 'killed at once: it has nothing left to do');
    assert.deepStrictEqual(worker.posted, [], 'no polite request first');

    // Its exit is the result of that kill, not a crash, and it is not heard any more.
    worker.emit('message', MINING);
    worker.emit('exit', 1);
    assert.strictEqual(miner.state(), state);
    assert.deepStrictEqual(miner.clock.waiting(), []);
    miner.clock.advance(CRASH_WINDOW_MS);
    assert.deepStrictEqual([miner.workers.length, worker.terminations], [1, 1], 'retrying cannot fix an address nobody can be paid at');

    // The user can try again by hand: a new session, with nothing of the old one in it.
    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, error: null, notice: null, hashrate: 0 });
    // A fatal error after a crash ends it just the same.
    crash(miner);
    miner.clock.advance(RESTART_DELAYS_MS[0]);
    miner.workers.at(-1).emit('message', { type: 'fatal', code: 'INVALID_WALLET', message: 'not a valid address' });
    assertFields(miner.state(), { phase: PHASE.ERROR, running: false });
    miner.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(miner.workers.length, 3);
}

function restartAppliesNewSettingsToARunningMiner() {
    const miner = createHarness();
    const first = startMining(miner);
    miner.workerData = { walletAddress: WALLET, cpuLimit: 10 };
    miner.controller.restart();

    assert.deepStrictEqual(first.posted, [{ type: 'stop' }]);
    assert.strictEqual(miner.workers.length, 2);
    assert.deepStrictEqual(miner.workers[1].workerData, { walletAddress: WALLET, cpuLimit: 10 }, 'the new settings are the point of it');
    const state = miner.state();
    assertFields(state, { phase: PHASE.CONNECTING, running: true, connection: 'connecting', hashrate: 0, error: null });

    // The old thread is still closing its socket; what it says no longer counts.
    first.emit('message', MINING);
    first.emit('message', { type: 'hashrate', hashrate: 99999 });
    assert.strictEqual(miner.state(), state);
    miner.clock.advance(STOP_GRACE_MS);
    assert.strictEqual(first.terminations, 1);
    assert.strictEqual(isLive(miner.workers[1]), true, 'the new worker is not touched');
}

function restartDoesNotStartAStoppedMiner() {
    const miner = createHarness();
    miner.controller.restart();
    assert.strictEqual(miner.workers.length, 0, 'never started');
    assertFields(miner.state(), { phase: PHASE.IDLE, running: false });

    startMining(miner);
    miner.controller.stop();
    miner.controller.restart();
    assert.strictEqual(miner.workers.length, 1, 'stopped by the user');

    startMining(miner).emit('message', FATAL);
    miner.controller.restart();
    assert.deepStrictEqual([miner.workers.length, miner.controller.isRunning()], [2, false], 'ended by a fatal error');
    // Saving new settings is how a refused address gets corrected: the error
    // about the old one must not stay on screen.
    assertFields(miner.state(), { phase: PHASE.IDLE, running: false, error: null });

    // New settings can also be the reason a running miner must not go on.
    const worker = startMining(miner);
    miner.workerData = { walletAddress: '', cpuLimit: 50 };
    miner.controller.restart();
    assert.deepStrictEqual(worker.posted, [{ type: 'stop' }]);
    assert.strictEqual(miner.workers.length, 3);
    assertFields(miner.state(), { phase: PHASE.ERROR, running: false });
    assert.deepStrictEqual([miner.state().error.code, miner.controller.isRunning()], ['NO_WALLET', false]);
}

function disposeKillsAtOnceAndSchedulesNothing() {
    const miner = createHarness();
    const worker = startMining(miner);
    const changes = miner.changes.length;
    miner.controller.dispose();
    assert.strictEqual(worker.terminations, 1);
    assert.deepStrictEqual(miner.clock.waiting(), [], 'no grace period on the way out');

    // The app is closing: nothing may be restarted or announced any more.
    worker.emit('message', { type: 'share_accepted', id: 100 });
    worker.emit('exit', 1);
    miner.clock.advance(CRASH_WINDOW_MS);
    assert.deepStrictEqual([miner.workers.length, worker.terminations], [1, 1]);
    assert.strictEqual(miner.changes.length, changes, 'no state change during shutdown');
    assert.deepStrictEqual([miner.shares, miner.saved], [[], []]);
    assert.doesNotThrow(() => miner.controller.dispose(), 'a second call finds nothing to do');
    assert.strictEqual(worker.terminations, 1);
    // Not even new settings bring the miner back after that.
    miner.controller.restart();
    assert.deepStrictEqual([miner.workers.length, miner.controller.isRunning()], [1, false]);

    // A restart that was pending is cancelled.
    const waiting = createHarness();
    startMining(waiting);
    crash(waiting);
    waiting.controller.dispose();
    assert.deepStrictEqual(waiting.clock.waiting(), []);
    waiting.clock.advance(CRASH_WINDOW_MS);
    assert.strictEqual(waiting.workers.length, 1);
}

function aWorkerThatCannotBeCreatedIsReported() {
    const miner = createHarness();
    miner.spawnError = new Error('Cannot find module miner.worker.js');
    assert.deepStrictEqual(miner.controller.start(), { ok: false, error: 'WORKER_START_FAILED' });
    assertFields(miner.state(), { phase: PHASE.ERROR, running: false, connection: 'idle' });
    assertFields(miner.state().error, { code: 'WORKER_START_FAILED', message: 'Cannot find module miner.worker.js', at: START });
    assert.strictEqual(miner.controller.isRunning(), false);
    assert.strictEqual(loggedWith(miner, 'error', miner.spawnError).length, 1);
    assert.deepStrictEqual(miner.clock.waiting(), [], 'this is not a crash: no automatic retry');

    // The next attempt is a clean start.
    miner.spawnError = null;
    assert.deepStrictEqual(miner.controller.start(), { ok: true });
    assertFields(miner.state(), { phase: PHASE.CONNECTING, running: true, error: null });
}

// --- Controller: log --------------------------------------------------------

function theLogIsDiscreetAndTracesShares() {
    const miner = createHarness();
    const worker = startMining(miner);
    const loud = () => miner.log.filter((entry) => entry.level === 'error');
    const proof = { jobId: 'job-7f', hash: 'ab'.repeat(32), extraNonce2: '0000002a', ntime: '5e9e7c00', nonce: '1dac2b7c' };

    worker.emit('message', { type: 'share_submitted', id: 100, blockCandidate: false, shareDifficulty: 1.5, ...proof });
    for (const value of Object.values(proof)) {
        assert.ok(JSON.stringify(miner.log).includes(value), `the log has no trace of ${value}`);
    }
    assert.deepStrictEqual(loud(), [], 'an ordinary share is routine');
    // The one line a winner will look for is written at the highest level.
    worker.emit('message', { type: 'share_submitted', id: 101, blockCandidate: true, ...proof, hash: 'cd'.repeat(32) });
    assert.strictEqual(loud().length, 1);
    assert.ok(JSON.stringify(loud()[0]).includes('cd'.repeat(32)));

    // The speed arrives once a second, for days: a line each would bury the rest.
    const lines = miner.log.length;
    for (let second = 0; second < 100; second++) worker.emit('message', { type: 'hashrate', hashrate: 27000 + second });
    assert.strictEqual(miner.log.length, lines);

    // A pool can repeat the address it was given, in any of its messages and in
    // capitals. The log shows it shortened, like everywhere else.
    const echoes = [
        { type: 'error', code: 'AUTH_FAILED', message: `Invalid address ${WALLET}` },
        { type: 'notice', message: `Welcome ${WALLET.toUpperCase()}.rig1` },
        { type: 'share_rejected', id: 7, reason: `Unauthorized worker ${WALLET}`, code: 24 },
        { type: 'share_unknown', id: 8, reason: WALLET },
        report('disconnected', { reason: `closed for ${WALLET.toLowerCase()}`, retryInMs: 5000 }),
    ];
    const before = miner.log.length;
    for (const message of echoes) worker.emit('message', message);
    const echoed = JSON.stringify(miner.log.slice(before));
    assert.strictEqual(miner.log.length - before, echoes.length, 'premise: each of them is logged');
    assert.strictEqual(echoed.split('1A1zP1...vfNa').length - 1, echoes.length, `each time in its short form: ${echoed}`);
    const ended = createHarness();
    startMining(ended).emit('message', { type: 'fatal', code: 'INVALID_WALLET', message: `${WALLET} cannot be paid` });
    assert.ok(JSON.stringify(ended.log).includes('1A1zP1...vfNa cannot be paid'));
    for (const log of [miner.log, ended.log]) {
        assert.strictEqual(JSON.stringify(log).toLowerCase().includes(WALLET.toLowerCase()), false);
    }
    // What the worker passes on was cleaned and cut by sanitizeText(). An
    // address with characters in it that are not seen, and one that the cut
    // falls into, are shortened too.
    const disguised = createHarness();
    const speaker = startMining(disguised);
    const split = `${WALLET.slice(0, 17)}\u200b${WALLET.slice(17, 20)}\u034f${WALLET.slice(20)}`;
    speaker.emit('message', { type: 'notice', message: sanitizeText(`Welcome ${split}`) });
    speaker.emit('message', {
        type: 'share_rejected', id: 9, code: 20, reason: sanitizeText(`${'Unauthorized worker '.repeat(7)}${WALLET}.rig1 is not allowed`),
    });
    const written = JSON.stringify(disguised.log);
    assert.ok(written.includes('Welcome 1A1zP1...vfNa'), written);
    assert.ok(written.includes('Unauthorized worker 1A1zP1...'), written);
    assert.strictEqual(written.includes(WALLET.slice(0, 8)), false, 'no more of it than the short form shows');
    // Mining goes on with another address: that one is shortened from then on.
    const next = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
    const changed = createHarness();
    startMining(changed);
    changed.workerData = { walletAddress: next, cpuLimit: 50 };
    changed.controller.restart();
    changed.workers.at(-1).emit('message', { type: 'notice', message: `Welcome ${next}` });
    assert.ok(JSON.stringify(changed.log).includes('Welcome 3J98t1...WNLy'), JSON.stringify(changed.log.at(-1)));
    assert.strictEqual(JSON.stringify(changed.log).includes(next), false);

    for (const message of EVERY_MESSAGE) worker.emit('message', message);
    // When mining began and ended frames everything else in the log: one line
    // for each start and each stop, none for a stop with nothing to stop.
    const framed = miner.log.length;
    miner.controller.start();
    miner.controller.restart();
    miner.controller.stop();
    miner.controller.stop();
    assert.strictEqual(miner.log.length - framed, 4);
    // A log file gets shared when asking for help: with every kind of line in
    // it by now, it must still not tie itself to a wallet.
    assert.strictEqual(JSON.stringify(miner.log).includes(WALLET), false);
    assert.ok(miner.log.some((entry) => JSON.stringify(entry).includes('INVALID_WALLET')), 'the reason it ended is in the log');
}

// --- Random walks -----------------------------------------------------------

// Small fixed-seed generator (mulberry32): the walks look random but are the
// same on every run, so a failure can be replayed from its seed and step.
function createRandom(seed) {
    let state = seed;
    return function below(limit) {
        state = (state + 0x6D2B79F5) | 0;
        let mixed = Math.imul(state ^ (state >>> 15), state | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return Math.floor(((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296 * limit);
    };
}

// What has to be true after every step, whatever happened before.
function assertConsistent(miner, label) {
    const state = miner.state();
    const live = miner.workers.filter(isLive).length;
    const restarts = miner.clock.waiting().filter((timer) => [...RESTART_DELAYS_MS, CRASH_LOOP_WAIT_MS].includes(timer.delay)).length;
    // A session that goes on in the error phase: it waits for its next
    // attempt, or it is signed in and waits for work that can be hashed.
    const retried = state.phase === PHASE.ERROR && state.running;
    const attempts = ['refused', 'restarting'].includes(state.connection) && Number.isFinite(state.retryAt);
    const stalled = state.connection === 'authorized' && state.retryAt === null;
    const check = (condition, what) => assert.ok(condition, `${label}: ${what} (${JSON.stringify(state)})`);

    check(Object.isFrozen(state) && Object.values(PHASE).includes(state.phase), 'not a frozen state with a known phase');
    check(state.running === miner.controller.isRunning(), 'running disagrees with isRunning()');
    check(state.running ? state.phase !== PHASE.IDLE : [PHASE.IDLE, PHASE.ERROR].includes(state.phase), 'running does not match the phase');
    check(state.phase !== PHASE.ERROR || state.error !== null, 'the error phase without an error');
    check(state.running || state.error === null || state.phase === PHASE.ERROR, 'a stopped miner shows an error without the error phase');
    check(!retried || attempts || stalled, 'a running miner in the error phase that waits for nothing');
    check(state.phase !== PHASE.MINING || state.connection === 'mining', 'mining without a mining connection');
    check(state.running || (state.connection === 'idle' && state.retryAt === null), 'a stopped miner still shows a connection');
    check(Number.isFinite(state.hashrate) && state.hashrate >= 0, 'the speed is not a usable number');
    check(state.hashrate === 0 || state.phase === PHASE.MINING, 'a speed is shown while not mining');
    check(state.retryAt === null || (Number.isFinite(state.retryAt) && (state.phase === PHASE.CONNECTING || retried)),
        'a countdown outside a wait');
    check(live === (state.running && state.connection !== 'restarting' ? 1 : 0), `${live} live workers do not match the state`);
    check(restarts === (state.connection === 'restarting' ? 1 : 0), `${restarts} pending restarts do not match the state`);
    check(miner.workers.every((worker) => worker.terminations <= 1 && !worker.killedAfterExit),
        'a worker was killed twice or after it had gone');
    check(miner.changes.length === 0 || miner.changes.at(-1) === state, 'the last notification is not the current state');
    check(miner.saved.length === 0 || JSON.stringify(miner.saved.at(-1)) === JSON.stringify(state.shares), 'the saved totals are behind');
}

function walk(seed, steps) {
    const random = createRandom(seed);
    const pick = (list) => list[random(list.length)];
    const miner = createHarness();
    for (let step = 0; step < steps; step++) {
        const label = `seed ${seed} step ${step}`;
        const before = miner.state();
        // The newest worker half of the time: it is the only one that can still be listened to.
        const worker = miner.workers.length > 0 ? pick([miner.workers.at(-1), pick(miner.workers)]) : null;
        const wasLive = worker !== null && isLive(worker);
        const action = Math.max(0, random(13) - 1); // start twice as often as the rest: a stopped miner tests little
        if (action === 0) {
            const result = miner.controller.start();
            const { phase, running, error } = miner.state();
            if (result.ok) assert.ok(running, `${label}: a start that worked leaves it running`);
            else assert.ok(phase === PHASE.ERROR && error.code === result.error, `${label}: a refused start shows why`);
        } else if (action === 1) {
            miner.controller.stop();
            assert.strictEqual(miner.state().phase, PHASE.IDLE, label);
        } else if (action === 2) {
            miner.controller.restart();
            assert.ok(before.running || !miner.state().running, `${label}: restart() started a stopped miner`);
        } else if (action === 3) {
            miner.workerData = { walletAddress: pick([WALLET, WALLET, WALLET, '', 'not-an-address']), cpuLimit: 50 };
        } else if (action === 4) {
            miner.spawnError = random(3) === 0 ? new Error('cannot spawn') : null;
        } else if (action === 5) {
            miner.clock.advance(pick([0, 1, 999, 1000, STOP_GRACE_MS, 5000, 30000, 60000, CRASH_WINDOW_MS, CRASH_LOOP_WAIT_MS]));
        } else if (worker !== null && !worker.exited) {
            // A thread that is gone says nothing more; any other may speak or end.
            if (action === 6) worker.emit('exit', random(2));
            else worker.emit('message', pick([...EVERY_MESSAGE, MINING, MINING, { type: 'stopped' }, null]));
            if (!wasLive) assert.strictEqual(miner.state(), before, `${label}: a worker that was let go was listened to`);
        }
        assertConsistent(miner, label);
    }
}

function randomWalksKeepEverythingConsistent() {
    // assertConsistent() tells restart timers from grace timers by their delay.
    assert.ok(![...RESTART_DELAYS_MS, CRASH_LOOP_WAIT_MS].includes(STOP_GRACE_MS), 'premise: no restart delay equals the grace period');
    for (let seed = 1; seed <= 40; seed++) walk(seed, 300);
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    startSpawnsExactlyOneWorker, listenersCountsAndClockAreOptional,
    workerMessagesDriveTheState, sharesAreCountedSavedAndAnnounced, throwingListenersAreLoggedAndSurvived,
    stopAsksTheWorkerToStopAndLetsGoOfIt, stopKillsOnlyAWorkerThatDoesNotLeave, aShareStillWaitingBecomesUnknown,
    aFailedSaveOfTheTotalsIsLoggedAndSurvived, nobodyCanWriteToTheState,
    aFatalMessageEndsTheSession, restartAppliesNewSettingsToARunningMiner, restartDoesNotStartAStoppedMiner,
    disposeKillsAtOnceAndSchedulesNothing, aWorkerThatCannotBeCreatedIsReported,
    theLogIsDiscreetAndTracesShares,
    randomWalksKeepEverythingConsistent,
];

module.exports = function run() {
    runCases('miner-controller', CASES,
        'start/stop, messages, listeners, share totals, fatal errors, restart, dispose, log, random walks');
};
