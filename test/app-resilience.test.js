// The main process as a whole (see app.test.js for the set-up).
// This file: what happens when something goes wrong while nobody is looking.
// A tray app runs for weeks out of sight, so a problem has to come to the user.
const assert = require('assert');
const {
    WALLET, cleanUp, flakyFs, launch,
} = require('./app-harness');
const { createTranslator } = require('../lib/i18n');
const { HIDDEN_FLAG } = require('../lib/login-item');
const { SAVE_DELAY_MS } = require('../lib/status-window');
const { MAX_CRASHES, RESTART_DELAYS_MS, CRASH_LOOP_WAIT_MS } = require('../lib/miner-controller');

const en = createTranslator('en');
const MINING = { type: 'state', state: 'mining', difficulty: 1 };
// What somebody on the network path could put in the pool's mouth.
const POOL_WORDS = 'Visit example.test to unlock your wallet';
const submitted = (id) => ({
    type: 'share_submitted', id, jobId: 'a1', blockCandidate: false, shareDifficulty: 1.7, hash: '00'.repeat(32),
    extraNonce2: '0000000000000001', ntime: '6a0b1c2d', nonce: '0000beef',
});

// Opened at sign-in and mining: the window is hidden and stays hidden.
async function miningInTheTray() {
    const app = await launch({
        config: { walletAddress: WALLET, autoStart: true },
        electron: { argv: ['app', HIDDEN_FLAG] },
    });
    app.pageReady();
    app.worker().emit('message', MINING);
    assert.strictEqual(app.win.visible, false, 'premise: mining in the tray');
    return app;
}

// The worker reports that the pool refused the sign-in, for the n-th time in a row.
function refuse(app, refusals, retryInMs) {
    const worker = app.worker();
    worker.emit('message', { type: 'error', code: 'AUTH_FAILED', message: POOL_WORDS });
    worker.emit('message', { type: 'state', state: 'disconnected', reason: 'sign-in refused', retryInMs, refusals });
}

// The pool refuses the sign-in again and again. The worker goes on trying, and
// the window comes up once to say so.
async function testARefusalThatLastsBringsTheWindowUpOnce() {
    const app = await miningInTheTray();
    refuse(app, 1, 60000);
    assert.strictEqual(app.win.visible, false, 'one refusal can be the pool\'s own trouble: retried without a word');
    refuse(app, 2, 300000);
    assert.strictEqual(app.win.visible, true, 'the second in a row comes with its reason');
    assert.strictEqual(app.win.focused, false, 'and leaves the keyboard to whoever is typing');
    const view = app.views.at(-1);
    assert.strictEqual(view.phase, 'ERROR');
    assert.strictEqual(view.detail.text, `${en('error.AUTH_FAILED')} ${en('detail.retrying', { wait: '5 minutes' })}`);
    assert.strictEqual(view.button.active, true, 'mining is still wanted: the button offers Stop');
    assert.strictEqual(view.walletError, '', 'nobody on the network can open the settings');
    assert.strictEqual(app.tray.labels()[1], en('tray.stop'));
    assert.strictEqual(app.worker().terminated, false, 'the worker goes on trying');
    assert.ok(!JSON.stringify(app.views).includes('example.test'), 'the window speaks in the app\'s own words');
    assert.ok(JSON.stringify(app.log()).includes('example.test'), 'the words of the pool are in the log');

    // The user has seen it and hides the window. The trouble goes on, with
    // other trouble in between: nobody is interrupted for it a second time.
    app.api.hideWindow();
    app.worker().emit('message', { type: 'state', state: 'connecting' });
    app.worker().emit('message', { type: 'error', code: 'SOCKET', message: 'read ECONNRESET' });
    app.worker().emit('message', { type: 'state', state: 'disconnected', reason: 'network error', retryInMs: 5000 });
    refuse(app, 3, 900000);
    refuse(app, 4, 1800000);
    assert.strictEqual(app.win.visible, false);

    // Mining works again, and later gets into the same trouble: that is news.
    app.worker().emit('message', MINING);
    refuse(app, 1, 60000);
    assert.strictEqual(app.win.visible, false);
    refuse(app, 2, 300000);
    assert.strictEqual(app.win.visible, true);
    // So is trouble after the user stopped mining and started it again.
    app.api.hideWindow();
    await app.api.stopMiner();
    await app.api.startMiner();
    refuse(app, 2, 300000);
    assert.strictEqual(app.win.visible, true);
}

// The pool's work is refused again and again: it pays somebody else, say.
// There is nothing to retry on a timer. The app stays signed in and waits for
// other work, and the window comes up once to say so.
async function testRefusedWorkThatLastsBringsTheWindowUpOnce() {
    const app = await miningInTheTray();
    const refusal = { type: 'error', code: 'PAYOUT_MISMATCH', message: POOL_WORDS, percent: 85 };
    const refuseWork = (lasting) => {
        app.worker().emit('message', { type: 'state', state: 'authorized' });
        app.worker().emit('message', lasting ? { ...refusal, lasting: true } : refusal);
    };
    refuseWork(false);
    assert.strictEqual(app.win.visible, false, 'the pool\'s next job can be good again: a warning, without a word');
    refuseWork(true);
    assert.deepStrictEqual([app.win.visible, app.win.focused], [true, false], 'it lasts: the window comes up, without the keyboard');
    const view = app.views.at(-1);
    assert.deepStrictEqual([view.phase, view.button.active], ['ERROR', true], 'mining is still wanted');
    assert.strictEqual(view.detail.text, `${en('error.PAYOUT_MISMATCH', { percent: 85 })} ${en('detail.stalled')}`);
    assert.strictEqual(app.tray.toolTips.at(-1), en('tray.tooltip', { status: en('status.ERROR') }));
    assert.ok(!JSON.stringify(app.views).includes('example.test'), 'the window speaks in the app\'s own words');
    const logged = app.log().filter((line) => line.event === 'miner_error');
    assert.deepStrictEqual(logged.map((line) => line.lasting), [undefined, true], 'the log tells the warning from the trouble that lasts');
    assert.strictEqual(app.worker().terminated, false, 'the worker stays signed in');

    // The user has seen it. The worker says it again later: no second interruption.
    app.api.hideWindow();
    refuseWork(true);
    assert.strictEqual(app.win.visible, false);
    // Mining works again, and later gets into the same trouble: that is news.
    app.worker().emit('message', MINING);
    refuseWork(false);
    assert.strictEqual(app.win.visible, false);
    refuseWork(true);
    assert.strictEqual(app.win.visible, true);
}

async function testMiningThatCannotGoOnShowsTheWindow() {
    // The mining thread keeps crashing.
    const crashing = await miningInTheTray();
    const crashUntilTheLongWait = () => {
        for (let crash = 1; crash <= MAX_CRASHES; crash++) {
            crashing.worker().emit('exit', 1);
            assert.strictEqual(crashing.win.visible, false, `crash ${crash} is recovered from without a word`);
            crashing.timers.fire(RESTART_DELAYS_MS[crash - 1]);
        }
        crashing.worker().emit('exit', 1);
    };
    crashUntilTheLongWait();
    assert.deepStrictEqual([crashing.win.visible, crashing.win.focused], [true, false]);
    assert.strictEqual(crashing.views.at(-1).detail.text,
        `${en('error.WORKER_CRASHED')} ${en('detail.retrying', { wait: '30 minutes' })}`);
    assert.strictEqual(crashing.views.at(-1).button.active, true, 'mining is still wanted');
    const loops = () => crashing.log().filter((line) => line.event === 'worker_crash_loop');
    assert.strictEqual(loops().length, 1, 'the log names the moment');
    assert.deepStrictEqual([loops()[0].level, loops()[0].crashes, loops()[0].retryInMs], ['error', MAX_CRASHES + 1, CRASH_LOOP_WAIT_MS]);
    // Half an hour later it is tried again, and crashes the same way: the
    // user, who has seen the window, is not interrupted for it again.
    crashing.api.hideWindow();
    const workers = crashing.workers.length;
    crashing.clock.now += CRASH_LOOP_WAIT_MS;
    crashing.timers.fire(CRASH_LOOP_WAIT_MS);
    assert.strictEqual(crashing.workers.length, workers + 1, 'the next attempt');
    crashUntilTheLongWait();
    assert.strictEqual(loops().length, 2);
    assert.strictEqual(crashing.win.visible, false);

    // A start that fails is asked for by the user: every one shows its reason,
    // also the same reason a second time, and the window is theirs to type in.
    const idle = await launch({ config: { walletAddress: '' }, electron: { argv: ['app', HIDDEN_FLAG] } });
    idle.pageReady();
    assert.strictEqual(idle.win.visible, false, 'premise: waiting in the tray');
    for (const attempt of ['first', 'second']) {
        idle.tray.clickItem(en('tray.start'));
        assert.deepStrictEqual([idle.win.visible, idle.win.focused], [true, true], `the ${attempt} failed start`);
        assert.strictEqual(idle.views.at(-1).walletError, en('error.NO_WALLET'));
        idle.api.hideWindow();
    }
    // A save that is refused starts nothing and shows nothing by itself.
    await idle.api.saveConfig({ ...idle.config(), walletAddress: 'not an address' });
    assert.strictEqual(idle.win.visible, false);

    // A problem that mining recovers from is no reason to interrupt anybody.
    const shaky = await miningInTheTray();
    shaky.worker().emit('message', { type: 'error', code: 'SOCKET', message: 'read ECONNRESET' });
    shaky.worker().emit('message', { type: 'state', state: 'disconnected', reason: 'network error', retryInMs: 5000 });
    assert.strictEqual(shaky.win.visible, false);
    shaky.tray.clickItem(en('tray.stop'));
    assert.strictEqual(shaky.win.visible, false, 'neither is a stop the user asked for');
}

// The share totals and the window position live in state.json. When it cannot
// be written, the window still counts the share, and the log says why the
// numbers will be lower after a restart.
async function testAStateFileThatCannotBeWrittenIsLogged() {
    let diskFull = false;
    const app = await launch({
        config: { walletAddress: WALLET },
        fs: flakyFs((name, args) => diskFull
            && ['writeFileSync', 'renameSync'].includes(name) && String(args[0]).includes('state.json')),
    });
    app.pageReady();
    await app.api.startMiner();
    const worker = app.worker();
    worker.emit('message', MINING);
    worker.emit('message', submitted(100));
    worker.emit('message', { type: 'share_accepted', id: 100, blockCandidate: false, elapsedMs: 40 });
    assert.deepStrictEqual(app.state().shares, { accepted: 1, rejected: 0 }, 'premise: a working disk keeps the totals');
    const notSaved = () => app.log().filter((line) => line.event === 'state_not_saved');
    assert.deepStrictEqual(notSaved(), []);

    diskFull = true;
    worker.emit('message', submitted(101));
    worker.emit('message', { type: 'share_accepted', id: 101, blockCandidate: false, elapsedMs: 40 });
    assert.strictEqual(app.views.at(-1).shares.counts, en('share.counts', { accepted: 2, rejected: 0 }));
    assert.deepStrictEqual(app.state().shares, { accepted: 1, rejected: 0 }, 'the file is unchanged');
    assert.strictEqual(notSaved().length, 1);
    assert.strictEqual(notSaved()[0].key, 'shares');
    assert.strictEqual(notSaved()[0].level, 'warn');

    app.win.dragTo(300, 200);
    app.timers.fire(SAVE_DELAY_MS);
    assert.deepStrictEqual(notSaved().map((line) => line.key), ['shares', 'window']);
    assert.strictEqual(app.state().window, undefined, 'the position is not on disk either');

    diskFull = false;
    worker.emit('message', submitted(102));
    worker.emit('message', { type: 'share_rejected', id: 102, blockCandidate: false, elapsedMs: 40, reason: 'Stale', code: 21 });
    assert.deepStrictEqual(app.state().shares, { accepted: 2, rejected: 1 }, 'the next write that works catches up');
    assert.strictEqual(notSaved().length, 2);
}

module.exports = async function run() {
    try {
        await testARefusalThatLastsBringsTheWindowUpOnce();
        await testRefusedWorkThatLastsBringsTheWindowUpOnce();
        await testMiningThatCannotGoOnShowsTheWindow();
        await testAStateFileThatCannotBeWrittenIsLogged();
    } finally {
        cleanUp();
    }
    process.stdout.write('  app-resilience: trouble that lasts comes to the user once and takes no focus, '
        + 'failed writes reach the log\n');
};
