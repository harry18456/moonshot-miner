// End-to-end run: the real app in real Electron, against a stand-in pool on
// 127.0.0.1, on settings of its own (nothing of an installed copy is touched).
//
//   npm run test:e2e
//
// driver.js acts inside the app; this file starts it, plays the pool and then
// checks what only the outside can see: what the pool received and what the
// app left on disk.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { startFakePool, shareIsValid, extraNonce1Of } = require('../fake-pool');
const { WALLET } = require('../worker-harness');
const { SHARE_LOG } = require('../../lib/app');
const { readLog, failures } = require('./app-log');

const ROOT = path.join(__dirname, '..', '..');
const DRIVER = path.join(__dirname, 'driver.js');
// About 215,000 hashes per share: a share every second or so, not a flood.
const DIFFICULTY = 0.00005;
const TIMEOUT_MS = 180000;

function launch({ userData, pool, resultFile }) {
    const electronPath = require('electron'); // from plain Node this is the path of the binary
    const args = ['-r', DRIVER, ROOT, `--user-data-dir=${userData}`];
    // Hosted Linux runners cannot use Chromium's own sandbox.
    if (process.platform === 'linux' && process.env.CI) args.push('--no-sandbox');
    const env = {
        ...process.env,
        MOONSHOT_E2E: '1',
        MOONSHOT_POOL_HOST: pool.host,
        MOONSHOT_POOL_PORT: String(pool.port),
        MOONSHOT_E2E_RESULT: resultFile,
    };
    // A developer's shell may carry these; they would change what is run.
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.WALLET_ADDRESS;
    const child = spawn(electronPath, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            child.kill();
            resolve({ code: null, timedOut: true, output });
        }, TIMEOUT_MS);
        child.on('exit', (code) => {
            clearTimeout(timer);
            resolve({ code, timedOut: false, output });
        });
    });
}

// What the pool saw: the handshake, and nothing but valid shares.
function checkPool(pool, version) {
    const of = (method) => pool.received.filter((message) => message.method === method);
    assert.ok(pool.sessions() >= 2, `the miner connected ${pool.sessions()} time(s); a reconnect was expected`);
    for (const subscribe of of('mining.subscribe')) assert.deepStrictEqual(subscribe.params, [`MoonshotMiner/${version}`]);
    for (const authorize of of('mining.authorize')) assert.deepStrictEqual(authorize.params, [WALLET, 'x']);
    const submits = of('mining.submit');
    assert.ok(submits.length >= 2, `the pool received ${submits.length} share(s)`);
    for (const submit of submits) {
        assert.strictEqual(submit.params[0], WALLET);
        assert.ok(shareIsValid(pool.notification, submit.params, { extraNonce1: extraNonce1Of(submit.session), difficulty: DIFFICULTY }),
            `the pool could not verify share ${submit.id}`);
    }
    assert.deepStrictEqual(pool.answers.filter((answer) => !answer.accepted), [], 'the pool rejected a share');
    return `${pool.sessions()} connections, ${submits.length} shares, all verified by the pool`;
}

// What the app left behind in its data folder.
function checkFiles(userData, version) {
    const { text, entries } = readLog(userData);
    const events = entries.map((entry) => entry.event);
    for (const event of ['app_start', 'window_ready', 'config_saved', 'miner_start', 'pool_connected', 'pool_authorized',
        'share_submitted', 'share_accepted', 'pool_disconnected', 'miner_stop', 'second_instance', 'app_quit']) {
        assert.ok(events.includes(event), `the log has no ${event} entry`);
    }
    assert.deepStrictEqual(failures(entries), [], 'the log reports a failure');
    assert.ok(!text.includes(WALLET), 'the log contains the full wallet address');
    const start = entries.find((entry) => entry.event === 'app_start');
    assert.strictEqual(start.version, version);
    assert.strictEqual(start.packaged, false);
    assert.strictEqual(events.at(-1), 'app_quit', 'something was logged after the app said goodbye');
    // The shares have a file of their own, with the same lines. (A share that
    // also makes a block of the stand-in pool is rare, and it is one of them.)
    assert.strictEqual(SHARE_LOG.fileName, 'shares.log');
    const shareText = fs.readFileSync(path.join(userData, 'logs', 'shares.log'), 'utf8');
    const shareLines = shareText.split('\n').filter(Boolean);
    assert.deepStrictEqual(shareLines.map((line) => JSON.parse(line)), entries.filter((entry) => SHARE_LOG.events.includes(entry.event)));
    assert.ok(shareLines.length >= 4, `shares.log has ${shareLines.length} lines`);
    assert.ok(!shareText.includes(WALLET), 'shares.log contains the full wallet address');

    const read = (name) => JSON.parse(fs.readFileSync(path.join(userData, name), 'utf8').replace(/^\uFEFF/, ''));
    assert.strictEqual(read('config.json').config.walletAddress, WALLET);
    const state = read('state.json');
    assert.ok(state.shares.accepted >= 2 && state.shares.rejected === 0, JSON.stringify(state.shares));
    assert.deepStrictEqual(Object.keys(state.window).sort(), ['anchor', 'x', 'y']);
    const ready = entries.find((entry) => entry.event === 'window_ready');
    return `${entries.length} log lines, page ready after ${ready.ms} ms, ${state.shares.accepted} accepted shares on disk`;
}

function report(steps) {
    for (const step of steps) {
        process.stdout.write(`${step.ok ? 'ok  ' : 'FAIL'} ${step.name} (${step.ms} ms)${step.detail ? `\n       ${step.detail}` : ''}\n`);
    }
}

async function main() {
    const { version } = require(path.join(ROOT, 'package.json'));
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-e2e-'));
    const resultFile = path.join(userData, 'e2e-result.json');
    const pool = await startFakePool({ difficulty: DIFFICULTY, dropAfterAccepted: 1 });
    let failure = null;
    let run = null;
    try {
        run = await launch({ userData, pool, resultFile });
        const result = fs.existsSync(resultFile) ? JSON.parse(fs.readFileSync(resultFile, 'utf8')) : null;
        if (result) report(result.steps);
        if (run.timedOut) throw new Error(`The app did not finish within ${TIMEOUT_MS} ms`);
        if (!result) throw new Error(`The app wrote no result (exit code ${run.code})`);
        if (result.failure) throw new Error(result.failure);
        assert.strictEqual(run.code, 0, 'the app did not exit cleanly');
        const outside = [
            ['the pool received a correct handshake and only valid shares', () => checkPool(pool, version)],
            ['the log and the saved files are complete and name no full address', () => checkFiles(userData, version)],
        ];
        for (const [name, check] of outside) {
            const startedAt = Date.now();
            report([{ name, ok: true, ms: Date.now() - startedAt, detail: check() }]);
        }
        process.stdout.write(`\nEnd-to-end run passed: ${result.steps.length + outside.length} checks\n`);
    } catch (error) {
        failure = error;
    } finally {
        await pool.close();
    }
    if (failure) {
        process.stderr.write(`\nEnd-to-end run FAILED: ${failure.stack || failure}\n`);
        if (run) process.stderr.write(`\n--- output of the app ---\n${run.output.slice(-6000)}\n`);
        process.stderr.write(`\nThe data folder of this run is kept: ${userData}\n`);
        process.exit(1);
    }
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

main().catch((error) => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exit(1);
});
