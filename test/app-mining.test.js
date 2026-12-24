// The main process as a whole (see app.test.js for the set-up).
// This file: starting and stopping the miner, shares, notifications, saving
// settings, languages and the sign-in entry, each from the page's side of IPC.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    ROOT, START_TIME, WALLET, OTHER_WALLET, cleanUp, flakyFs, launch,
} = require('./app-harness');
const { createTranslator, formatHashrate } = require('../lib/i18n');
const { HIDDEN_FLAG } = require('../lib/login-item');

const en = createTranslator('en');
const zh = createTranslator('zh-TW');
// Well-formed, but anyone could spend what it receives (a pay-to-anchor output).
const ANYONE_CAN_SPEND = 'bc1pfeessrawgf';

const share = (id, extra = {}) => ({ id, blockCandidate: false, elapsedMs: 40, ...extra });
const submitted = (id, extra = {}) => ({
    type: 'share_submitted', id, jobId: 'a1', blockCandidate: false, shareDifficulty: 1.7, hash: '00'.repeat(32),
    extraNonce2: '0000000000000001', ntime: '6a0b1c2d', nonce: '0000beef', ...extra,
});

async function testStartNeedsAUsableAddress() {
    const app = await launch();
    app.pageReady();
    assert.deepStrictEqual(await app.api.startMiner(), { ok: false, error: 'NO_WALLET' });
    assert.strictEqual(app.workers.length, 0);
    let view = app.views.at(-1);
    assert.strictEqual(view.phase, 'ERROR');
    assert.strictEqual(view.walletError, en('error.NO_WALLET'));
    assert.strictEqual(view.errorAt, START_TIME);
    assert.strictEqual(view.button.active, false);

    app.clock.now += 5000;
    await app.api.startMiner();
    assert.strictEqual(app.views.at(-1).errorAt, START_TIME + 5000, 'each attempt is its own occurrence');

    // Started from the tray while the window is hidden: the reason is shown.
    app.api.hideWindow();
    app.tray.clickItem(en('tray.start'));
    assert.strictEqual(app.win.visible, true);
    assert.strictEqual(app.views.at(-1).walletError, en('error.NO_WALLET'));

    const file = path.join(app.userData, 'config.json');
    const before = fs.readFileSync(file, 'utf8');
    assert.deepStrictEqual(await app.api.saveConfig({ walletAddress: `${WALLET.slice(0, -1)}b` }),
        { ok: false, errors: { walletAddress: en('error.INVALID_WALLET') } });
    assert.deepStrictEqual(await app.api.saveConfig({ walletAddress: ANYONE_CAN_SPEND }),
        { ok: false, errors: { walletAddress: en('error.UNSUPPORTED_WALLET') } });
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'a refused address is not stored');
    assert.strictEqual(app.views.at(-1).phase, 'ERROR', 'and the error stays until it is fixed');

    const saved = await app.api.saveConfig({ walletAddress: `  ${WALLET}  ` });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.warning, '');
    assert.strictEqual(saved.config.walletAddress, WALLET);
    assert.strictEqual(app.config().walletAddress, WALLET);
    view = app.views.at(-1);
    assert.strictEqual(view.phase, 'IDLE');
    assert.strictEqual(view.walletError, '');
    assert.strictEqual(view.errorAt, 0);
    assert.strictEqual(app.workers.length, 0, 'saving does not start mining by itself');
    assert.deepStrictEqual(await app.api.startMiner(), { ok: true });
    assert.strictEqual(app.workers.length, 1);
}

async function testMiningFromStartToStop() {
    const app = await launch({ config: { walletAddress: WALLET, cpuLimit: 30 } });
    app.pageReady();
    assert.deepStrictEqual(await app.api.startMiner(), { ok: true });
    const worker = app.worker();
    assert.strictEqual(worker.file, path.join(ROOT, 'miner.worker.js'));
    assert.deepStrictEqual(worker.workerData, {
        walletAddress: WALLET, cpuLimit: 30, appVersion: '1.2.3', pool: null, easyWork: false,
    });
    let view = app.views.at(-1);
    assert.strictEqual(view.phase, 'CONNECTING');
    assert.strictEqual(view.button.text, en('ui.stop'));
    assert.strictEqual(app.tray.labels()[1], en('tray.stop'));
    assert.deepStrictEqual(await app.api.startMiner(), { ok: true }, 'a second Start is harmless');
    assert.strictEqual(app.workers.length, 1);

    worker.emit('message', { type: 'state', state: 'connected' });
    worker.emit('message', { type: 'state', state: 'authorized' });
    worker.emit('message', { type: 'state', state: 'mining', difficulty: 1 });
    worker.emit('message', { type: 'hashrate', hashrate: 123456 });
    view = app.views.at(-1);
    assert.strictEqual(view.phase, 'MINING');
    assert.strictEqual(view.hashrate, formatHashrate(123456));
    const miningTip = (rate) => en('tray.tooltip.rate', { status: en('status.MINING'), hashrate: formatHashrate(rate) });
    assert.strictEqual(app.tray.toolTips.at(-1), miningTip(123456));

    // A hidden window costs nothing; the tray tooltip still follows.
    app.api.hideWindow();
    const sent = app.views.length;
    worker.emit('message', { type: 'hashrate', hashrate: 200000 });
    assert.strictEqual(app.views.length, sent);
    assert.strictEqual(app.tray.toolTips.at(-1), miningTip(200000));
    app.tray.clickItem(en('tray.show'));
    assert.strictEqual(app.views.length, sent + 1);
    assert.strictEqual(app.views.at(-1).hashrate, formatHashrate(200000));

    // One share: sent, then accepted 400 ms later.
    worker.emit('message', submitted(100));
    assert.strictEqual(app.notifications.length, 0, 'sending a share is not news');
    assert.strictEqual(app.views.at(-1).pill.text, en('status.share.submitted'));
    app.clock.now += 400;
    worker.emit('message', { type: 'share_accepted', ...share(100, { elapsedMs: 400 }) });
    assert.strictEqual(app.notifications.length, 1);
    assert.deepStrictEqual(app.notifications[0].options, {
        title: en('notify.accepted.title'), body: en('notify.accepted.body'), icon: path.join(ROOT, 'icon.png'),
    });
    assert.strictEqual(app.notifications[0].shown, true);
    assert.deepStrictEqual(app.state().shares, { accepted: 1, rejected: 0 });
    view = app.views.at(-1);
    assert.strictEqual(view.shares.counts, en('share.counts', { accepted: 1, rejected: 0 }));
    assert.strictEqual(view.pill.text, en('status.share.accepted'));

    // The "Accepted" flash ends by itself; after that nothing ticks.
    const ticking = () => app.timers.pending.filter((timer) => timer.delay === 1000).length;
    assert.strictEqual(ticking(), 1);
    app.clock.now += 3000;
    app.timers.fire(1000);
    assert.strictEqual(app.views.at(-1).pill.text, en('status.MINING'));
    assert.strictEqual(ticking(), 0, 'no timer runs while nothing changes with time');

    app.api.hideWindow();
    app.notifications[0].emit('click');
    assert.deepStrictEqual([app.win.visible, app.win.focused], [true, true], 'a click on the notification opens the window, ready to use');

    // A burst of shares gives one notification, but every share is counted.
    worker.emit('message', { type: 'share_accepted', ...share(101) });
    assert.strictEqual(app.notifications.length, 1);
    assert.deepStrictEqual(app.state().shares, { accepted: 2, rejected: 0 });
    worker.emit('message', { type: 'share_rejected', ...share(102, { reason: 'Above target', code: 23 }) });
    assert.strictEqual(app.notifications.length, 2);
    assert.strictEqual(app.notifications[1].options.title, en('notify.rejected.title'));
    assert.strictEqual(app.notifications[1].options.body, en('notify.rejected.body', { reason: en('reject.23') }));
    assert.ok(!app.notifications[1].options.body.includes('Above target'), 'in the app\'s words, not in the pool\'s');
    assert.strictEqual(app.views.at(-1).shares.last.startsWith(`Last share: rejected (${en('reject.23')})`), true);
    assert.deepStrictEqual(app.state().shares, { accepted: 2, rejected: 1 });
    app.clock.now += 30000;
    worker.emit('message', { type: 'share_accepted', ...share(103) });
    assert.strictEqual(app.notifications.length, 3);

    // The log keeps what identifies each share.
    const sentLine = app.log().find((line) => line.event === 'share_submitted');
    assert.strictEqual(sentLine.id, 100);
    assert.strictEqual(sentLine.jobId, 'a1');
    assert.strictEqual(sentLine.extraNonce2, '0000000000000001');
    assert.strictEqual(sentLine.ntime, '6a0b1c2d');
    assert.strictEqual(sentLine.nonce, '0000beef');
    assert.strictEqual(sentLine.hash, '00'.repeat(32));
    const refused = app.log().find((line) => line.event === 'share_rejected');
    assert.strictEqual(refused.level, 'warn');
    assert.strictEqual(refused.reason, 'Above target');
    assert.strictEqual(refused.code, 23);
    assert.strictEqual(app.log().filter((line) => line.event === 'share_accepted').length, 3);
    assert.ok(!app.events().includes('hashrate'), 'the speed is not logged once a second');
    // The shares are kept in a file of their own as well: trouble with the
    // connection can fill the main log, and a share is rare.
    const kept = app.shareLog();
    assert.deepStrictEqual(kept.map((line) => [line.event, line.id]), [
        ['share_submitted', 100], ['share_accepted', 100], ['share_accepted', 101], ['share_rejected', 102], ['share_accepted', 103],
    ]);
    assert.deepStrictEqual(kept, app.log().filter((line) => line.event.startsWith('share_')), 'the same lines as in the main log');
    assert.ok(app.events().includes('pool_connecting') || app.events().includes('miner_start'), 'premise: the main log has more');

    assert.deepStrictEqual(await app.api.stopMiner(), { ok: true });
    assert.deepStrictEqual(worker.posted, [{ type: 'stop' }]);
    assert.strictEqual(worker.terminated, false, 'the worker gets time to close its connection');
    view = app.views.at(-1);
    assert.strictEqual(view.phase, 'IDLE');
    assert.strictEqual(view.hashrate, formatHashrate(0), 'no speed is shown while nothing is hashed');
    assert.strictEqual(view.button.text, en('ui.start'));
    assert.strictEqual(app.tray.labels()[1], en('tray.start'));
    assert.strictEqual(app.tray.toolTips.at(-1), en('tray.tooltip', { status: en('status.IDLE') }));
    worker.emit('message', { type: 'state', state: 'mining', difficulty: 1 });
    worker.emit('message', { type: 'hashrate', hashrate: 999 });
    assert.strictEqual(app.views.at(-1).phase, 'IDLE', 'a stopped worker can no longer change what is shown');
    app.timers.fire(2000);
    assert.strictEqual(worker.terminated, true, 'a worker that ignores the stop request is ended');

    await app.api.startMiner();
    const second = app.worker();
    await app.api.stopMiner();
    second.emit('exit', 0);
    app.timers.fire(2000);
    assert.strictEqual(second.terminated, false, 'one that leaves by itself is not killed');
    assert.strictEqual(app.views.at(-1).phase, 'IDLE', 'an exit that was asked for is not a crash');
    assert.strictEqual(app.workers.length, 2);

    // The totals are kept across restarts of the app.
    const next = await launch({ userData: app.userData });
    next.pageReady();
    assert.strictEqual(next.views.at(-1).shares.counts, en('share.counts', { accepted: 3, rejected: 1 }));
}

async function testCrashesRestartAndOnlyAnUnusableAddressEndsMining() {
    const app = await launch({ config: { walletAddress: WALLET } });
    app.pageReady();
    await app.api.startMiner();
    const first = app.worker();
    first.emit('message', { type: 'state', state: 'mining', difficulty: 1 });
    first.emit('exit', 1);
    let view = app.views.at(-1);
    assert.strictEqual(view.phase, 'CONNECTING');
    assert.strictEqual(view.detail.text, en('detail.restarting', { seconds: 1 }));
    assert.strictEqual(view.button.active, true, 'Stop stays available while the restart is pending');
    assert.strictEqual(app.workers.length, 1);
    app.timers.fire(1000);
    assert.strictEqual(app.workers.length, 2);
    assert.ok(app.events().includes('worker_exit'));

    // A sign-in the pool refuses is the worker's to try again: the pool can be
    // wrong about an address. The window says what goes on, and mining stays on.
    const second = app.worker();
    second.emit('message', { type: 'error', code: 'AUTH_FAILED', message: 'Invalid bitcoin address' });
    second.emit('message', { type: 'state', state: 'disconnected', reason: 'sign-in refused', retryInMs: 60000, refusals: 1 });
    view = app.views.at(-1);
    assert.strictEqual(view.phase, 'CONNECTING');
    assert.strictEqual(view.detail.text, `${en('error.AUTH_FAILED')} ${en('detail.retrying', { wait: '60 s' })}`);
    assert.strictEqual(view.detail.tone, 'warn');
    assert.deepStrictEqual([second.terminated, view.button.active, app.tray.labels()[1]], [false, true, en('tray.stop')]);

    // The worker itself finds no address it could be paid at: nothing to retry.
    second.emit('message', { type: 'fatal', code: 'INVALID_WALLET', message: 'The wallet address is not a usable Bitcoin address' });
    assert.strictEqual(second.terminated, true);
    view = app.views.at(-1);
    assert.strictEqual(view.phase, 'ERROR');
    assert.strictEqual(view.walletError, en('error.INVALID_WALLET'));
    assert.strictEqual(view.button.active, false);
    assert.strictEqual(app.tray.labels()[1], en('tray.start'));
    second.emit('exit', 1);
    app.timers.fire(1000);
    assert.strictEqual(app.workers.length, 2, 'an address nobody can be paid at is not retried');

    // The error stays until the user acts on it; saving something else is not that.
    const config = app.config();
    await app.api.saveConfig({ ...config, minimalMode: true });
    assert.strictEqual(app.views.at(-1).phase, 'ERROR');
    assert.strictEqual(app.views.at(-1).errorAt, view.errorAt, 'and it is still the same occurrence');
    await app.api.saveConfig({ ...config, walletAddress: OTHER_WALLET });
    assert.strictEqual(app.views.at(-1).phase, 'IDLE', 'a new address is a new chance');

    // The tray menu stops the miner too.
    await app.api.startMiner();
    const third = app.worker();
    assert.strictEqual(app.tray.labels()[1], en('tray.stop'));
    app.tray.clickItem(en('tray.stop'));
    assert.deepStrictEqual(third.posted, [{ type: 'stop' }]);
    assert.strictEqual(app.views.at(-1).phase, 'IDLE');
    assert.strictEqual(app.tray.labels()[1], en('tray.start'));

    // A problem the user cannot fix in the address field does not open the settings.
    class NoThreads {
        constructor() { throw new Error('thread limit reached'); }
    }
    const broken = await launch({ config: { walletAddress: WALLET }, Worker: NoThreads });
    broken.pageReady();
    assert.deepStrictEqual(await broken.api.startMiner(), { ok: false, error: 'WORKER_START_FAILED' });
    view = broken.views.at(-1);
    assert.strictEqual(view.phase, 'ERROR');
    assert.strictEqual(view.detail.text, `${en('error.WORKER_START_FAILED', { message: 'thread limit reached' })}.`);
    assert.strictEqual(view.walletError, '');
    assert.ok(broken.events().includes('worker_start_failed'));
}

async function testSavingRestartsOnlyWhenTheMinerNeedsIt() {
    const app = await launch({ config: { walletAddress: WALLET, cpuLimit: 30 } });
    app.pageReady();
    await app.api.startMiner();
    const first = app.worker();

    let saved = await app.api.saveConfig({ ...app.config(), minimalMode: true, notifyShares: false, autoStart: true });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(app.workers.length, 1, 'the pool connection is kept');
    assert.deepStrictEqual(first.posted, []);
    assert.deepStrictEqual(app.config(), {
        walletAddress: WALLET, cpuLimit: 30, minimalMode: true, autoStart: true, openAtLogin: false,
        notifyShares: false, language: 'auto',
    });

    saved = await app.api.saveConfig({ ...saved.config, cpuLimit: 80 });
    assert.deepStrictEqual(first.posted, [{ type: 'stop' }]);
    assert.strictEqual(app.workers.length, 2);
    assert.strictEqual(app.worker().workerData.cpuLimit, 80);
    assert.strictEqual(app.views.at(-1).phase, 'CONNECTING');

    saved = await app.api.saveConfig({ ...saved.config, walletAddress: OTHER_WALLET });
    assert.strictEqual(app.workers.length, 3);
    assert.strictEqual(app.worker().workerData.walletAddress, OTHER_WALLET);

    await app.api.saveConfig(saved.config);
    assert.strictEqual(app.workers.length, 3, 'saving the same settings changes nothing');

    await app.api.stopMiner();
    saved = await app.api.saveConfig({ ...saved.config, walletAddress: WALLET });
    assert.strictEqual(app.workers.length, 3, 'a stopped miner stays stopped');

    const text = fs.readFileSync(path.join(app.userData, 'logs', 'moonshot.log'), 'utf8');
    assert.ok(!text.includes(WALLET) && !text.includes(OTHER_WALLET), 'the full address never reaches the log');
    assert.ok(text.includes('1A1zP1...vfNa'), 'a masked form does, to tell addresses apart');
    const line = app.log().filter((entry) => entry.event === 'config_saved').at(-1);
    assert.deepStrictEqual(line.changed, ['walletAddress']);
    assert.strictEqual(line.persisted, true);

    // The disk says no: the settings apply for this session and the user is told.
    let diskFull = false;
    const dry = await launch({
        config: { walletAddress: WALLET },
        fs: flakyFs((name, args) => diskFull
            && ['writeFileSync', 'renameSync'].includes(name) && String(args[0]).includes('config.json')),
    });
    assert.strictEqual(dry.config().cpuLimit, 50, 'premise: the defaults were written at startup');
    diskFull = true;
    const result = await dry.api.saveConfig({ ...dry.config(), cpuLimit: 70 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.config.cpuLimit, 70);
    assert.strictEqual(result.warning, en('error.SAVE_FAILED'));
    assert.strictEqual(dry.config().cpuLimit, 50, 'the file is unchanged');
    await dry.api.startMiner();
    assert.strictEqual(dry.worker().workerData.cpuLimit, 70);
}

async function testLanguageFollowsTheSettingEverywhere() {
    const app = await launch({ electron: { locale: 'zh-TW' } });
    app.pageReady();
    const boot = await app.api.bootstrap();
    assert.strictEqual(boot.locale, 'zh-TW', 'the system language is used until the user chooses one');
    assert.strictEqual(boot.strings['ui.start'], zh('ui.start'));
    assert.notStrictEqual(zh('ui.start'), en('ui.start'), 'premise: the two catalogs differ');
    assert.deepStrictEqual(app.tray.labels(), [zh('tray.hide'), zh('tray.start'), zh('tray.logs'), zh('tray.quit')]);
    assert.strictEqual(app.views.at(-1).pill.text, zh('status.IDLE'));

    const saved = await app.api.saveConfig({ ...boot.config, walletAddress: WALLET, language: 'en' });
    assert.strictEqual(saved.locale, 'en');
    assert.strictEqual(saved.strings['ui.start'], en('ui.start'));
    assert.deepStrictEqual(app.tray.labels(), [en('tray.hide'), en('tray.start'), en('tray.logs'), en('tray.quit')]);
    assert.strictEqual(app.views.at(-1).pill.text, en('status.IDLE'));

    await app.api.startMiner();
    app.worker().emit('message', { type: 'share_accepted', ...share(100) });
    assert.strictEqual(app.notifications[0].options.title, en('notify.accepted.title'));
    await app.api.saveConfig({ ...saved.config, language: 'zh-TW' });
    app.clock.now += 60000;
    app.worker().emit('message', { type: 'share_accepted', ...share(101) });
    assert.strictEqual(app.notifications[1].options.title, zh('notify.accepted.title'));
    assert.strictEqual(app.workers.length, 1, 'changing the language does not interrupt mining');

    const next = await launch({ userData: app.userData, electron: { locale: 'en-US' } });
    assert.strictEqual((await next.api.bootstrap()).locale, 'zh-TW', 'the choice outlives the app');
}

async function testAutoStartAndSettingsFromOlderVersions() {
    // config.json and the sign-in entry exactly as version 1.1.x wrote them.
    const exe = 'C:\\Program Files\\Moonshot Miner\\Moonshot Miner.exe';
    const app = await launch({
        config: { walletAddress: WALLET, intensity: 1000, minimalMode: false, autoStart: true, openAtLogin: true },
        electron: { isPackaged: true, platform: 'win32', argv: ['Moonshot Miner.exe', HIDDEN_FLAG], loginCommand: exe },
    });
    assert.strictEqual(app.process.execPath, exe, 'premise: the old entry names this very program');
    assert.deepStrictEqual(app.config(), {
        walletAddress: WALLET, cpuLimit: 9, minimalMode: false, autoStart: true, openAtLogin: true,
        notifyShares: true, language: 'auto',
    });
    assert.strictEqual(app.workers.length, 1, 'mining starts by itself');
    assert.strictEqual(app.worker().workerData.cpuLimit, 9, 'the old pause of 1000 ms becomes 9 % of a core');
    app.pageReady();
    assert.strictEqual(app.win.visible, false, 'opened at sign-in: it stays in the tray');
    // The old entry had no quotes and no --hidden: it is rewritten once.
    assert.deepStrictEqual(app.record.loginItems, [{ openAtLogin: true, path: `"${exe}"`, args: [HIDDEN_FLAG] }]);
    assert.ok(app.events().includes('login_item_repaired'));

    let saved = await app.api.saveConfig({ ...app.config(), minimalMode: true });
    assert.strictEqual(app.record.loginItems.length, 1, 'saving something else leaves the entry alone');
    saved = await app.api.saveConfig({ ...saved.config, openAtLogin: false });
    assert.strictEqual(saved.warning, '');
    assert.deepStrictEqual(app.record.loginItems.at(-1), { openAtLogin: false, path: `"${exe}"`, args: [HIDDEN_FLAG] });
    assert.strictEqual(app.workers.length, 1, 'which does not disturb the miner');

    // An entry that is already right is not written again at startup: writing
    // it would switch back on what the user switched off in Task Manager.
    const current = await launch({
        config: { walletAddress: WALLET, openAtLogin: true },
        electron: { isPackaged: true, platform: 'win32', loginCommand: `"${exe}" ${HIDDEN_FLAG}` },
    });
    assert.deepStrictEqual(current.record.loginItems, []);
    assert.ok(!current.events().includes('login_item_repaired'));
    // Switched off in the app: nothing is registered behind the user's back.
    const off = await launch({
        config: { walletAddress: WALLET, openAtLogin: false },
        electron: { isPackaged: true, platform: 'win32' },
    });
    assert.deepStrictEqual(off.record.loginItems, []);
    // The app was moved or reinstalled elsewhere: the entry follows it.
    const moved = await launch({
        config: { walletAddress: WALLET, openAtLogin: true },
        electron: { isPackaged: true, platform: 'win32', loginCommand: `"D:\\Old\\Moonshot Miner.exe" ${HIDDEN_FLAG}` },
    });
    assert.strictEqual(moved.record.loginItems.length, 1);
    // macOS has no command line that can go stale: an item the user removed in
    // System Settings is not put back at the next launch.
    const mac = await launch({
        config: { walletAddress: WALLET, openAtLogin: true },
        electron: { isPackaged: true, platform: 'darwin' },
    });
    assert.deepStrictEqual(mac.record.loginItems, []);
    const macSaved = await mac.api.saveConfig({ ...mac.config(), openAtLogin: false });
    assert.strictEqual(macSaved.warning, '');
    assert.deepStrictEqual(mac.record.loginItems, [{ openAtLogin: false }]);

    const empty = await launch({ config: { autoStart: true } });
    empty.pageReady();
    assert.strictEqual(empty.workers.length, 0);
    assert.strictEqual(empty.views.at(-1).phase, 'IDLE', 'no address yet is not an error at startup');
    assert.strictEqual(empty.views.at(-1).detail.text, en('detail.noWallet'));

    // Opened at sign-in, but mining cannot start: say so instead of sitting silent in the tray.
    const stale = await launch({
        config: { walletAddress: ANYONE_CAN_SPEND, autoStart: true },
        electron: { argv: ['app', HIDDEN_FLAG] },
    });
    stale.pageReady();
    assert.strictEqual(stale.workers.length, 0);
    assert.strictEqual(stale.win.visible, true);
    assert.strictEqual(stale.views.at(-1).walletError, en('error.UNSUPPORTED_WALLET'));
}

// A view and the decision to refresh it must be about the same moment. With
// two readings of the clock, one just before a share flash ends and one just
// after, the page would get "Accepted" and never be told that it is over.
async function testAViewIsOneMomentInTime() {
    const app = await launch({ config: { walletAddress: WALLET } });
    app.pageReady();
    await app.api.startMiner();
    const worker = app.worker();
    worker.emit('message', { type: 'state', state: 'mining', difficulty: 1 });
    worker.emit('message', { type: 'share_accepted', ...share(100) });
    const acceptedAt = app.clock.now;
    const ticking = () => app.timers.pending.filter((timer) => timer.delay === 1000).length;
    assert.strictEqual(ticking(), 1, 'premise: the flash is followed to its end');

    // From here on the clock moves one millisecond every time it is read. The
    // next message is handled in the last two milliseconds of the flash.
    let time = acceptedAt + 2998;
    Object.defineProperty(app.clock, 'now', { get: () => time++, configurable: true });
    worker.emit('message', { type: 'hashrate', hashrate: 5000 });
    const shown = app.views.at(-1);
    if (shown.pill.text === en('status.share.accepted')) {
        assert.strictEqual(ticking(), 1, 'the page shows the flash, so somebody has to end it');
    } else {
        assert.strictEqual(shown.pill.text, en('status.MINING'));
        assert.strictEqual(ticking(), 0);
    }
}

async function testShareNotificationsCanBeTurnedOffButBlocksCannot() {
    const app = await launch({ config: { walletAddress: WALLET, notifyShares: false } });
    app.pageReady();
    await app.api.startMiner();
    const worker = app.worker();
    worker.emit('message', { type: 'share_accepted', ...share(100) });
    worker.emit('message', { type: 'share_rejected', ...share(101, { reason: 'Stale' }) });
    assert.strictEqual(app.notifications.length, 0);
    assert.deepStrictEqual(app.state().shares, { accepted: 1, rejected: 1 }, 'still counted');

    worker.emit('message', submitted(102, { blockCandidate: true, hash: 'ab'.repeat(32) }));
    assert.strictEqual(app.notifications.length, 1, 'a possible block is always announced');
    assert.strictEqual(app.notifications[0].options.title, en('notify.block.title'));
    assert.strictEqual(app.notifications[0].options.body, en('notify.block.submitted'));
    worker.emit('message', { type: 'share_accepted', ...share(102, { blockCandidate: true }) });
    assert.strictEqual(app.notifications.length, 2, 'and so is its answer, without a pause between the two');
    assert.strictEqual(app.notifications[1].options.body, en('notify.block.accepted'));
    const found = app.log().find((line) => line.event === 'block_candidate_found');
    assert.strictEqual(found.level, 'error', 'written at the level nobody filters out');
    assert.strictEqual(found.hash, 'ab'.repeat(32));
    assert.deepStrictEqual(app.shareLog().filter((line) => line.event === 'block_candidate_found'), [found], 'and kept with the shares');

    // Mining is stopped before the pool answers a second candidate. "Waiting
    // for the answer..." must not be the last thing the user hears about it.
    worker.emit('message', submitted(103, { blockCandidate: true }));
    assert.strictEqual(app.notifications.length, 3);
    await app.api.stopMiner();
    assert.strictEqual(app.notifications.length, 4);
    assert.strictEqual(app.notifications[3].options.body, en('notify.block.unknown'));
    assert.ok(app.log().some((line) => line.event === 'share_unknown' && line.id === 103 && line.reason === 'stopped'));
    assert.deepStrictEqual(app.shareLog().at(-1), app.log().find((line) => line.event === 'share_unknown'),
        'a share without an answer is kept with the others');
    assert.strictEqual(app.views.at(-1).shares.last.startsWith(en('share.last.unknown', { time: '' })), true);

    const unsupported = await launch({ config: { walletAddress: WALLET }, electron: { notificationsSupported: false } });
    await unsupported.api.startMiner();
    unsupported.worker().emit('message', { type: 'share_accepted', ...share(100) });
    assert.strictEqual(unsupported.notifications.length, 0);
    assert.ok(unsupported.events().includes('notification_skipped'));
    assert.deepStrictEqual(unsupported.state().shares, { accepted: 1, rejected: 0 });

    const quiet = await launch({ config: { walletAddress: WALLET }, electron: { env: { MOONSHOT_E2E: '1' } } });
    await quiet.api.startMiner();
    quiet.worker().emit('message', { type: 'share_accepted', ...share(100) });
    assert.strictEqual(quiet.notifications.length, 0, 'automated runs do not pop up on the desktop');
}

async function testOpenAtSignInOnLinux() {
    const appImage = '/home/me/Apps/Moonshot Miner.AppImage';
    const app = await launch({ electron: { isPackaged: true, platform: 'linux', env: { APPIMAGE: appImage } } });
    const file = path.join(app.userData, 'home', '.config', 'autostart', 'moonshot-miner.desktop');
    let saved = await app.api.saveConfig({ ...app.config(), openAtLogin: true });
    assert.strictEqual(saved.warning, '');
    assert.ok(fs.readFileSync(file, 'utf8').includes(`\nExec="${appImage}" ${HIDDEN_FLAG}\n`));
    assert.deepStrictEqual(app.record.loginItems, [], 'Electron has no login items on Linux');
    saved = await app.api.saveConfig({ ...saved.config, openAtLogin: false });
    assert.strictEqual(saved.warning, '');
    assert.ok(!fs.existsSync(file));

    // At startup the file is only repaired: written when missing (older versions
    // never wrote one) or when it starts another file, otherwise left alone.
    const linux = { isPackaged: true, platform: 'linux', env: { APPIMAGE: appImage } };
    const on = { walletAddress: WALLET, openAtLogin: true };
    const fresh = await launch({ config: on, electron: linux });
    const entryFile = path.join(fresh.userData, 'home', '.config', 'autostart', 'moonshot-miner.desktop');
    const written = fs.readFileSync(entryFile, 'utf8');
    assert.ok(written.includes(`\nExec="${appImage}" ${HIDDEN_FLAG}\n`));
    const switchedOff = `${written}Hidden=true\n`; // how a desktop's own settings disable an entry
    fs.writeFileSync(entryFile, switchedOff);
    await launch({ userData: fresh.userData, electron: linux });
    assert.strictEqual(fs.readFileSync(entryFile, 'utf8'), switchedOff, 'the user\'s own change is kept');
    await launch({ userData: fresh.userData, electron: { ...linux, env: { APPIMAGE: '/opt/new/Moonshot.AppImage' } } });
    assert.ok(fs.readFileSync(entryFile, 'utf8').includes('\nExec="/opt/new/Moonshot.AppImage" --hidden\n'),
        'a moved AppImage is followed');

    const blocked = await launch({
        electron: { isPackaged: true, platform: 'linux' },
        fs: flakyFs((name, args) => name === 'mkdirSync' && String(args[0]).includes('autostart')),
    });
    const result = await blocked.api.saveConfig({ ...blocked.config(), openAtLogin: true });
    assert.strictEqual(result.ok, true, 'the setting itself is saved');
    assert.strictEqual(result.warning, en('error.LOGIN_ITEM_FAILED'));
    assert.strictEqual(blocked.config().openAtLogin, true);
    assert.ok(blocked.events().includes('login_item_failed'));
}

module.exports = async function run() {
    try {
        await testStartNeedsAUsableAddress();
        await testMiningFromStartToStop();
        await testCrashesRestartAndOnlyAnUnusableAddressEndsMining();
        await testSavingRestartsOnlyWhenTheMinerNeedsIt();
        await testLanguageFollowsTheSettingEverywhere();
        await testAutoStartAndSettingsFromOlderVersions();
        await testAViewIsOneMomentInTime();
        await testShareNotificationsCanBeTurnedOffButBlocksCannot();
        await testOpenAtSignInOnLinux();
    } finally {
        cleanUp();
    }
    process.stdout.write('  app-mining: start/stop, shares, notifications, saving, languages and the sign-in entry through IPC\n');
};
