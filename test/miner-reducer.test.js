// Behavioural tests for what lib/miner-controller.js does without a worker: its
// constants, a controller before it has started anything (the share totals it
// begins with, a start that is refused), and applyWorkerMessage(), the reducer
// that turns one worker message into the next state. The life of a worker and
// everything around it is tested in miner-controller.test.js and
// miner-recovery.test.js.
const assert = require('assert');
const {
    PHASE, INITIAL_STATE, RESTART_DELAYS_MS, MAX_CRASHES, CRASH_WINDOW_MS, CRASH_LOOP_WAIT_MS, STOP_GRACE_MS,
    applyWorkerMessage, createMinerController,
} = require('../lib/miner-controller');
const {
    WALLET, START, report, MINING, REFUSED, REFUSED_AGAIN, FATAL, STALLED, EVERY_MESSAGE, assertFields,
} = require('./controller-harness');
const { runCases } = require('./run-cases');

// Well-formed, but of a kind nobody owns: refused with a code of its own.
const UNSPENDABLE = 'bc1pfeessrawgf';
const RUNNING = Object.freeze({ ...INITIAL_STATE, running: true });
const kindOf = (message) => `${message.type} ${message.state || ''}`.trim();

function deepFreeze(value) {
    if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
    return Object.freeze(value);
}

// A session in full swing: the state most cases start from.
const BUSY = deepFreeze({
    ...RUNNING, phase: PHASE.MINING, connection: 'mining', hashrate: 5000, difficulty: 1, notice: 'Old notice',
    shares: { accepted: 7, rejected: 2 },
});
const share = (result, id, reason = '', blockCandidate = false, code = null) => (
    { result, id, at: START, reason, code, blockCandidate });
// What the reducer says about a refused sign-in when nothing else has named the problem.
const REFUSAL = { code: 'AUTH_FAILED', message: '', percent: null, at: START };

function reduce(messages, state = RUNNING) {
    return messages.reduce((current, message) => applyWorkerMessage(current, message, START), state);
}

// The state is handed to every listener. A listener that wrote to a part of
// it would change what all the others see.
function whatTheReducerBuildsCannotBeWrittenTo() {
    for (const message of EVERY_MESSAGE) {
        const next = applyWorkerMessage(BUSY, message, START);
        for (const part of ['shares', 'lastShare', 'error']) {
            if (next[part] !== null) assert.ok(Object.isFrozen(next[part]), `${kindOf(message)}: ${part}`);
        }
    }
}

// --- Constants, and a controller that has no worker yet ------------------------

function exportsCoherentConstants() {
    assert.deepStrictEqual(PHASE, { IDLE: 'IDLE', CONNECTING: 'CONNECTING', MINING: 'MINING', ERROR: 'ERROR' });
    // Shared by every caller: one stray write would poison all of them.
    for (const shared of [PHASE, INITIAL_STATE, INITIAL_STATE.shares, RESTART_DELAYS_MS]) assert.ok(Object.isFrozen(shared));
    // Every crash that is retried needs a delay of its own, each longer than the last.
    assert.strictEqual(MAX_CRASHES, RESTART_DELAYS_MS.length);
    RESTART_DELAYS_MS.forEach((delay, index) => assert.ok(delay > (RESTART_DELAYS_MS[index - 1] || 0), `delay ${index}`));
    // If the delays did not fit in the window, the first crash would be
    // forgotten before the last one counts and the limit could never be reached.
    assert.ok(RESTART_DELAYS_MS.reduce((sum, delay) => sum + delay, 0) < CRASH_WINDOW_MS);
    // After more crashes than that the worker is left alone for a long while:
    // long enough for the crashes before it to be forgotten when it ends.
    assert.ok(Number.isFinite(CRASH_LOOP_WAIT_MS) && CRASH_LOOP_WAIT_MS > CRASH_WINDOW_MS);
    assert.ok(!RESTART_DELAYS_MS.includes(CRASH_LOOP_WAIT_MS), 'the tests tell the two kinds of wait apart by their length');
    assert.ok(Number.isFinite(STOP_GRACE_MS) && STOP_GRACE_MS > 0, 'a worker gets some time to close its socket');
}

// A controller with nothing behind it. These cases end before a worker exists:
// what is counted here is whether one, or a timer, was asked for all the same.
function createIdleController(workerData, initialCounts) {
    const idle = { changes: [], spawned: 0, timers: 0, time: START };
    idle.controller = createMinerController({
        initialCounts, getWorkerData: () => workerData, logger: { info() {}, warn() {}, error() {} },
        onChange: (state) => { idle.changes.push(state); },
        spawnWorker: () => { idle.spawned += 1; return { on() {}, postMessage() {}, terminate() {} }; },
        now: () => idle.time, setTimer: () => { idle.timers += 1; }, clearTimer() {},
    });
    return idle;
}

// The totals come from a file anyone can edit: what is not a count becomes 0.
function startsIdleWithSanitisedTotals() {
    const create = (initialCounts) => createIdleController({ walletAddress: WALLET }, initialCounts).controller;
    const fresh = createIdleController({ walletAddress: WALLET }, { accepted: 12, rejected: 3 });
    assert.deepStrictEqual(fresh.controller.getState(), { ...INITIAL_STATE, shares: { accepted: 12, rejected: 3 } });
    assert.ok(Object.isFrozen(fresh.controller.getState()));
    assert.deepStrictEqual([fresh.controller.isRunning(), fresh.changes.length, fresh.spawned, fresh.timers], [false, 0, 0, 0],
        'creating the controller starts and announces nothing');

    const none = { accepted: 0, rejected: 0 };
    const cases = [
        [undefined, none], [null, none], ['12', none], [7, none], [{}, none], [[4, 5], none],
        [{ accepted: 5 }, { accepted: 5, rejected: 0 }], [{ accepted: -1, rejected: 2 }, { accepted: 0, rejected: 2 }],
        [{ accepted: 1.5, rejected: NaN }, none], [{ accepted: '4', rejected: Infinity }, none],
        [{ accepted: null, rejected: true }, none], [{ accepted: 2, rejected: 1, bonus: 9 }, { accepted: 2, rejected: 1 }],
    ];
    for (const [initialCounts, expected] of cases) {
        assert.deepStrictEqual(create(initialCounts).getState().shares, expected, JSON.stringify(initialCounts));
    }
    // The caller's object stays the caller's: later edits to it change nothing here.
    const initialCounts = { accepted: 2, rejected: 1 };
    const kept = create(initialCounts);
    initialCounts.accepted = 99;
    assert.strictEqual(kept.getState().shares.accepted, 2);
}

function startIsRefusedWithoutAUsableAddress() {
    const refusals = [
        ['', 'NO_WALLET'], [undefined, 'NO_WALLET'], ['not-an-address', 'INVALID_WALLET'],
        [WALLET.slice(0, -1), 'INVALID_WALLET'], [`${WALLET}x`, 'INVALID_WALLET'], [UNSPENDABLE, 'UNSUPPORTED_WALLET'],
    ];
    for (const [walletAddress, code] of refusals) {
        const idle = createIdleController({ walletAddress, cpuLimit: 50 });
        assert.deepStrictEqual(idle.controller.start(), { ok: false, error: code }, String(walletAddress));
        const state = idle.controller.getState();
        assertFields(state, { phase: PHASE.ERROR, running: false, connection: 'idle', hashrate: 0, retryAt: null }, code);
        assertFields(state.error, { code, at: START }, code);
        assert.deepStrictEqual([idle.spawned, idle.timers, idle.controller.isRunning()], [0, 0, false],
            `${code}: nothing may be spawned or scheduled`);
        assert.deepStrictEqual(idle.changes, [state], 'the refusal is announced once');
        // The page opens the settings once per refusal and tells refusals apart
        // by their time: pressing Start again must give a new one.
        idle.time += 4000;
        idle.controller.start();
        assert.deepStrictEqual(idle.changes.map((each) => each.error.at), [START, START + 4000]);
    }
    // The premise of all of the above: with a usable address the same controller starts.
    const usable = createIdleController({ walletAddress: WALLET, cpuLimit: 50 });
    assert.deepStrictEqual([usable.controller.start(), usable.spawned], [{ ok: true }, 1]);
}

// --- Reducer ----------------------------------------------------------------

function reducerIgnoresWhatItDoesNotKnow() {
    const unknown = [
        null, undefined, 0, 42, 'mining', true, [], [MINING], {}, { type: 'stopped' }, { type: 'nonsense' }, { type: 42 },
        { type: 'STATE', state: 'connecting' }, { type: 'state' }, report('paused'), { state: 'connecting' },
        // Names every object inherits are not message types.
        { type: 'constructor' }, { type: 'toString' }, report('constructor'),
    ];
    for (const message of unknown) {
        assert.strictEqual(applyWorkerMessage(BUSY, message, START + 1), BUSY, String(JSON.stringify(message)));
    }
}

// Each message changes exactly the fields listed next to it. A third entry
// names fields that may change or not: nothing in the design depends on them.
function reducerAppliesEveryMessage() {
    const offline = { phase: PHASE.CONNECTING, hashrate: 0 };
    const rows = [
        // What a pool said belongs to its connection: a new one starts without it.
        [report('connecting', { host: 'stratum.ckpool.org', port: 3333 }), { ...offline, connection: 'connecting', notice: null }],
        [report('connected'), { ...offline, connection: 'connected' }],
        [report('authorized'), { ...offline, connection: 'authorized' }],
        [report('mining', { difficulty: 16 }), { difficulty: 16 }, ['hashrate']],
        [report('disconnected', { reason: 'network error', retryInMs: 5000 }),
            { ...offline, connection: 'disconnected', retryAt: START + 5000 }],
        // A refused sign-in is tried again. The second in a row is an error
        // the user should see, and the session goes on all the same.
        [REFUSED, { ...offline, connection: 'refused', retryAt: START + 60000, error: REFUSAL }],
        [REFUSED_AGAIN, { phase: PHASE.ERROR, hashrate: 0, connection: 'refused', retryAt: START + 300000, error: REFUSAL }],
        [{ type: 'difficulty', difficulty: 0.5 }, { difficulty: 0.5 }],
        [{ type: 'hashrate', hashrate: 27100 }, { hashrate: 27100 }],
        [{ type: 'share_submitted', id: 100, jobId: 'a1', blockCandidate: false, shareDifficulty: 1.5 },
            { lastShare: share('submitted', 100) }],
        [{ type: 'share_accepted', id: 100, blockCandidate: true, elapsedMs: 80 },
            { lastShare: share('accepted', 100, '', true), shares: { accepted: 8, rejected: 2 } }],
        [{ type: 'share_rejected', id: 101, blockCandidate: false, elapsedMs: 80, reason: 'Above target', code: 23 },
            { lastShare: share('rejected', 101, 'Above target', false, 23), shares: { accepted: 7, rejected: 3 } }],
        [{ type: 'share_unknown', id: 102, reason: 'timeout', blockCandidate: false }, { lastShare: share('unknown', 102, 'timeout') }],
        [{ type: 'error', code: 'PAYOUT_MISMATCH', message: 'pays someone else', percent: 12.5 },
            { error: { code: 'PAYOUT_MISMATCH', message: 'pays someone else', percent: 12.5, at: START } }, ['hashrate']],
        // Refused work that lasts is an error the user should see. The session
        // stays signed in and waits for work that can be hashed.
        [STALLED, { phase: PHASE.ERROR, hashrate: 0, connection: 'authorized',
            error: { code: 'PAYOUT_MISMATCH', message: STALLED.message, percent: 85, at: START } }],
        [{ type: 'notice', message: 'Pool maintenance at noon' }, { notice: 'Pool maintenance at noon' }],
        [FATAL, { phase: PHASE.ERROR, running: false, connection: 'idle', hashrate: 0,
            error: { code: 'INVALID_WALLET', message: FATAL.message, percent: null, at: START } }, ['notice']],
    ];
    assert.deepStrictEqual(rows.map(([message]) => kindOf(message)), EVERY_MESSAGE.map(kindOf), 'the table covers every message');
    for (const [message, changes, unpinned = []] of rows) {
        const input = structuredClone(BUSY);
        const output = applyWorkerMessage(input, message, START);
        assert.deepStrictEqual(input, BUSY, `${kindOf(message)}: the state passed in was modified`);
        // The controller hands over frozen states, where a write is silently
        // lost: the result must not depend on one.
        assert.deepStrictEqual(applyWorkerMessage(BUSY, message, START), output, kindOf(message));
        const expected = { ...BUSY, ...changes };
        const comparable = { ...output, ...Object.fromEntries(unpinned.map((key) => [key, expected[key]])) };
        assert.deepStrictEqual(comparable, expected, kindOf(message));
    }
}

// Whatever is missing or of the wrong type, the state keeps values the view can print.
function reducerToleratesSloppyValues() {
    for (const bad of [-1, NaN, Infinity, -Infinity, '5000', null, undefined, {}, [5000]]) {
        const { hashrate } = applyWorkerMessage(BUSY, { type: 'hashrate', hashrate: bad }, START);
        assert.ok(Number.isFinite(hashrate) && hashrate >= 0, `hashrate ${String(bad)} became ${hashrate}`);
    }
    for (const bad of [undefined, null, '2', NaN, Infinity, {}]) {
        assert.strictEqual(applyWorkerMessage(BUSY, { type: 'difficulty', difficulty: bad }, START).difficulty, 1, String(bad));
        assert.strictEqual(applyWorkerMessage(BUSY, report('mining', { difficulty: bad }), START).difficulty, 1, String(bad));
    }
    // An unusable waiting time never puts the retry in the past, or makes it NaN.
    for (const retryInMs of [undefined, null, 'soon', NaN, -5000, -Infinity]) {
        const { retryAt } = applyWorkerMessage(BUSY, report('disconnected', { retryInMs }), START);
        assert.ok(Number.isFinite(retryAt) && retryAt >= START, `retryInMs ${String(retryInMs)} gave ${retryAt}`);
    }
    for (const fields of [{}, { code: 5, message: { text: 'x' }, percent: '12' }, { code: '', message: null, percent: NaN }]) {
        const { error } = applyWorkerMessage(BUSY, { type: 'error', ...fields }, START);
        assert.ok(typeof error.code === 'string' && error.code !== '' && typeof error.message === 'string', JSON.stringify(fields));
        assert.deepStrictEqual([error.percent, error.at], [null, START], JSON.stringify(fields));
    }
    // Work that pays the user nothing at all is still a figure, not "unknown".
    assert.strictEqual(applyWorkerMessage(BUSY, { type: 'error', code: 'PAYOUT_MISMATCH', percent: 0 }, START).error.percent, 0);
    for (const empty of ['', undefined, null, 42, {}]) {
        assert.strictEqual(applyWorkerMessage(BUSY, { type: 'notice', message: empty }, START).notice, null, String(empty));
    }
    // A share message without flag or reason is an ordinary share; text in
    // place of the flag does not make it a block candidate.
    const lastShareAfter = (message) => applyWorkerMessage(BUSY, message, START).lastShare;
    assert.deepStrictEqual(lastShareAfter({ type: 'share_unknown', id: 7 }), share('unknown', 7));
    assert.deepStrictEqual(lastShareAfter({ type: 'share_accepted', id: 8, blockCandidate: 'false' }), share('accepted', 8));
    // The pool's code for a refusal is a number, or it is not known.
    for (const code of ['23', NaN, Infinity, null, undefined, {}, [23]]) {
        assert.strictEqual(lastShareAfter({ type: 'share_rejected', id: 9, code }).code, null, String(code));
    }
    // A count of refusals that is no count is no refusal: a lost connection, as before.
    for (const refusals of [undefined, null, 0, -1, '2', NaN, Infinity, {}]) {
        assertFields(applyWorkerMessage(BUSY, report('disconnected', { retryInMs: 5000, refusals }), START),
            { phase: PHASE.CONNECTING, connection: 'disconnected', error: null }, String(refusals));
    }
}

// ckpool checks an address by asking its own bitcoin node, and reads no answer
// as "invalid". So one refusal can be the pool's own trouble: it is retried
// with a warning. The second in a row is shown as an error, and still retried.
function aRefusedSignInIsRetriedAndIsAnErrorTheSecondTime() {
    const refusal = { type: 'error', code: 'AUTH_FAILED', message: 'Invalid bitcoin address' };
    const once = reduce([refusal, REFUSED], BUSY);
    assertFields(once, { phase: PHASE.CONNECTING, running: true, connection: 'refused', hashrate: 0, retryAt: START + 60000 });
    assert.strictEqual(once.error.code, 'AUTH_FAILED');

    const twice = reduce([report('connecting'), report('connected'), refusal, REFUSED_AGAIN], once);
    assertFields(twice, { phase: PHASE.ERROR, running: true, connection: 'refused', hashrate: 0, retryAt: START + 300000 });
    assert.strictEqual(twice.error.code, 'AUTH_FAILED');
    assert.strictEqual(reduce([refusal, report('disconnected', { retryInMs: 1800000, refusals: 9 })], twice).phase, PHASE.ERROR);

    // The next attempt is under way: the wait is over, the reason stays until mining works.
    const retrying = reduce([report('connecting')], twice);
    assertFields(retrying, { phase: PHASE.CONNECTING, running: true, connection: 'connecting', retryAt: null });
    assert.strictEqual(retrying.error.code, 'AUTH_FAILED');
    assertFields(reduce([report('connected'), report('authorized'), MINING], retrying), { phase: PHASE.MINING, error: null });

    // The state names the problem whatever was said before the refusal.
    for (const before of [BUSY, { ...BUSY, error: Object.freeze({ code: 'SOCKET', message: 'read ECONNRESET', percent: null, at: START }) }]) {
        for (const message of [REFUSED, REFUSED_AGAIN]) {
            assert.deepStrictEqual(applyWorkerMessage(before, message, START).error, REFUSAL);
        }
    }
    // A refusal that was already named keeps its name, and its time.
    const named = applyWorkerMessage(BUSY, refusal, START - 5);
    assert.strictEqual(applyWorkerMessage(named, REFUSED, START).error, named.error);
}

// One refused job is a warning: the pool's next job can be good again. When the
// worker says that it lasts, it is an error, and the session goes on: the first
// work that can be hashed ends it.
function refusedWorkThatLastsIsAnErrorUntilWorkIsMined() {
    const warning = { type: 'error', code: 'PAYOUT_MISMATCH', message: STALLED.message, percent: 85 };
    const warned = reduce([report('authorized'), warning], BUSY);
    assertFields(warned, { phase: PHASE.CONNECTING, running: true, connection: 'authorized', hashrate: 0 });
    const stalled = reduce([STALLED], warned);
    assertFields(stalled, { phase: PHASE.ERROR, running: true, connection: 'authorized', hashrate: 0, retryAt: null });
    assert.deepStrictEqual([stalled.error.code, stalled.error.percent], ['PAYOUT_MISMATCH', 85]);
    // Other trouble in between does not end it; work that can be hashed does.
    assert.strictEqual(reduce([{ type: 'error', code: 'PROTOCOL', message: 'not JSON' }], stalled).phase, PHASE.ERROR);
    assertFields(reduce([MINING], stalled), { phase: PHASE.MINING, connection: 'mining', error: null });
    // A lost connection is waited out as always, and the reason stays on screen.
    const offline = reduce([report('disconnected', { retryInMs: 5000 })], stalled);
    assertFields(offline, { phase: PHASE.CONNECTING, connection: 'disconnected', retryAt: START + 5000 });
    assert.strictEqual(offline.error.code, 'PAYOUT_MISMATCH');
    // Said in the middle of a wait, it ends the countdown: nothing is retried, the pool's next job is awaited.
    assertFields(reduce([REFUSED_AGAIN, STALLED], BUSY), { phase: PHASE.ERROR, connection: 'authorized', retryAt: null });
    // Only `true` says that it lasts.
    for (const lasting of [undefined, false, 'true', 1, {}]) {
        assert.strictEqual(applyWorkerMessage(warned, { ...warning, lasting }, START).phase, PHASE.CONNECTING, String(lasting));
    }
}

function reducerShowsNothingThatIsOver() {
    // A late figure from a sweep that ended as the connection dropped must
    // not show a speed while nothing is being hashed.
    const idle = [INITIAL_STATE, RUNNING, reduce([report('authorized')]), reduce([report('disconnected')]), reduce([REFUSED]),
        reduce([REFUSED_AGAIN]), reduce([FATAL])];
    for (const state of idle) {
        assert.strictEqual(applyWorkerMessage(state, { type: 'hashrate', hashrate: 5000 }, START).hashrate, 0, state.connection);
    }
    // The reason for a lost connection is still known when the countdown starts...
    const offline = reduce([{ type: 'error', code: 'SOCKET', message: 'read ECONNRESET' }, report('disconnected', { retryInMs: 5000 })]);
    assert.deepStrictEqual([offline.error.code, offline.retryAt], ['SOCKET', START + 5000]);
    // ...whatever the connection does next ends the countdown, and working
    // again ends the warning.
    for (const next of ['connecting', 'connected', 'authorized']) {
        assertFields(applyWorkerMessage(offline, report(next), START), { connection: next, retryAt: null }, next);
    }
    assertFields(applyWorkerMessage(offline, MINING, START), { retryAt: null, error: null });
    assert.strictEqual(applyWorkerMessage(offline, FATAL, START).retryAt, null);
    // Whether mining is wanted is the controller's decision: no message switches it on.
    for (const message of EVERY_MESSAGE) {
        assert.strictEqual(applyWorkerMessage(INITIAL_STATE, message, START).running, false, kindOf(message));
    }
}

// What has to hold for a session whatever the worker says, and in whatever
// order. A fatal message is always the last one: the controller lets go of the
// worker when it arrives.
function assertSound(state, before, where) {
    const check = (condition, what) => assert.ok(condition, `${where}: ${what} (${JSON.stringify(state)})`);
    const ended = !state.running;
    check([PHASE.CONNECTING, PHASE.MINING, PHASE.ERROR].includes(state.phase), 'a session has no such phase');
    check((state.connection === 'idle') === ended && (!ended || state.phase === PHASE.ERROR), 'only a fatal error ends the session');
    // The errors a session lives through: a sign-in that was refused again
    // (it waits for the next attempt), and work that was refused again and
    // again (it stays signed in and waits for work).
    const waits = state.connection === 'refused' || (state.connection === 'authorized' && state.retryAt === null);
    check(state.phase !== PHASE.ERROR || ended || waits, 'the error phase in a session that waits for nothing');
    check((state.phase === PHASE.MINING) === (state.connection === 'mining'), 'phase and connection disagree about mining');
    check(Number.isFinite(state.hashrate) && state.hashrate >= 0, 'the speed is not a usable number');
    check(state.hashrate === 0 || state.phase === PHASE.MINING, 'a speed is kept while nothing is hashed');
    // A countdown without the line that shows it would tick for nothing.
    const counting = ['disconnected', 'refused'].includes(state.connection) && state.retryAt >= START;
    check(state.retryAt === null || counting, 'a retry time without a wait for a retry');
    check(state.phase !== PHASE.ERROR || state.error !== null, 'the error phase without a reason');
    const [gained, lost] = ['accepted', 'rejected'].map((key) => state.shares[key] - before.shares[key]);
    check([0, 1].includes(gained) && [0, 1].includes(lost) && gained + lost <= 1, 'the totals moved by more than one share');
}

function everyOrderOfMessagesKeepsTheStateSound() {
    const visit = (state, depth, path) => {
        for (const message of EVERY_MESSAGE) {
            const next = applyWorkerMessage(state, message, START + depth);
            assertSound(next, state, [...path, kindOf(message)].join(' > '));
            if (depth < 3 && message !== FATAL) visit(next, depth + 1, [...path, kindOf(message)]);
        }
    };
    // From a fresh connection and from the middle of mining: three messages
    // deep reaches every combination of connection, share and error.
    for (const start of [reduce([report('connecting')]), BUSY]) visit(start, 1, [start.connection]);
}

// Every case above has to be listed here to run.
const CASES = [
    exportsCoherentConstants, startsIdleWithSanitisedTotals, startIsRefusedWithoutAUsableAddress,
    reducerIgnoresWhatItDoesNotKnow, reducerAppliesEveryMessage, reducerToleratesSloppyValues,
    aRefusedSignInIsRetriedAndIsAnErrorTheSecondTime, refusedWorkThatLastsIsAnErrorUntilWorkIsMined,
    reducerShowsNothingThatIsOver,
    everyOrderOfMessagesKeepsTheStateSound,
    whatTheReducerBuildsCannotBeWrittenTo,
];

module.exports = function run() {
    runCases('miner-reducer', CASES,
        'constants, saved totals, refused starts, every message, sloppy values, countdown and speed resets, all orders three deep');
};
