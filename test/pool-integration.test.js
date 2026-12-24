// Integration test: the real worker file in a real worker thread, talking over
// real TCP to a local stand-in pool. Covers what the in-memory harness cannot:
// net.Socket options, real timers, structured-clone messaging and thread exit.
const assert = require('assert');
const path = require('path');
const { Worker } = require('worker_threads');
const { job, WALLET, EXTRANONCE1 } = require('./worker-harness');
const { startFakePool, shareIsValid } = require('./fake-pool');

const TIMEOUT_MS = 20000;
// About 4,300 hashes per share on average: found within the first sweeps.
const DIFFICULTY = 0.000001;
// No share in the time a test takes: the loop does full sweeps and rests in between.
const NO_SHARE_DIFFICULTY = 1000000;
// A thread that is asked to stop while it rests must not wait for the rest to end.
const PROMPT_EXIT_MS = 1000;

/**
 * Runs the real worker against a stand-in pool until it exits.
 * @param {object} options
 * @param {object} options.pool        from startFakePool()
 * @param {number} options.cpuLimit
 * @param {(message: object, worker: Worker) => void} options.onMessage  decides when to stop it
 * @returns {Promise<{ exitCode: number, messages: object[] }>}
 */
async function runWorker({ pool, cpuLimit, onMessage }) {
    const messages = [];
    const worker = new Worker(path.join(__dirname, '../miner.worker.js'), {
        workerData: {
            walletAddress: WALLET,
            cpuLimit,
            appVersion: 'itest',
            pool: { host: pool.host, port: pool.port },
            easyWork: true, // as the app passes for a stand-in pool
        },
    });
    try {
        const exitCode = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(
                `timed out; worker said: ${JSON.stringify(messages.map(m => m.type))}`)), TIMEOUT_MS);
            worker.on('error', reject);
            worker.on('message', (message) => {
                messages.push(message);
                onMessage(message, worker);
            });
            worker.on('exit', (code) => {
                clearTimeout(timer);
                resolve(code);
            });
        });
        return { exitCode, messages };
    } finally {
        await worker.terminate();
    }
}

async function minesAShareAndStopsCleanly() {
    const notification = job('live1');
    const pool = await startFakePool({ notification, difficulty: DIFFICULTY });
    const { received } = pool;
    try {
        const { exitCode, messages } = await runWorker({
            pool,
            cpuLimit: 100,
            // Stop only after the pool's answer came back through the socket.
            onMessage(message, worker) {
                if (message.type === 'share_accepted' || message.type === 'share_rejected') {
                    worker.postMessage({ type: 'stop' });
                }
            },
        });

        const types = messages.map(m => m.type);
        const states = messages.filter(m => m.type === 'state').map(m => m.state);
        assert.deepStrictEqual(states, ['connecting', 'connected', 'authorized', 'mining']);
        assert.strictEqual(received[0].method, 'mining.subscribe');
        assert.deepStrictEqual(received[0].params, ['MoonshotMiner/itest']);
        assert.deepStrictEqual(received[1].params, [WALLET, 'x']);
        assert.ok(received.some(m => m.method === 'mining.suggest_difficulty'));
        const submit = received.find(m => m.method === 'mining.submit');
        assert.ok(submit, 'a share reached the pool over TCP');
        assert.deepStrictEqual(submit.params.slice(0, 2), [WALLET, 'live1']);
        assert.ok(shareIsValid(notification, submit.params, { extraNonce1: EXTRANONCE1, difficulty: DIFFICULTY }),
            'the pool can rebuild the header and it meets the target');
        assert.deepStrictEqual(pool.answers[0], { session: 1, id: submit.id, accepted: true, error: null });
        assert.ok(types.includes('share_accepted'), `the pool accepted it: ${JSON.stringify(types)}`);
        assert.ok(!types.includes('share_rejected'));
        assert.ok(!types.includes('error') && !types.includes('fatal'), JSON.stringify(messages));
        assert.deepStrictEqual(messages.find(m => m.type === 'difficulty'), { type: 'difficulty', difficulty: DIFFICULTY });
        assert.ok(messages.find(m => m.type === 'hashrate').hashrate > 0, 'a real hashrate was measured');
        assert.strictEqual(types.at(-1), 'stopped');
        assert.strictEqual(exitCode, 0, 'the thread ends by itself after a stop request');
    } finally {
        await pool.close();
    }
}

// At 1 % of a core the loop rests about a hundred times as long as it works.
// The first speed report is sent as that rest begins.
async function stopsAtOnceWhileItRests() {
    const pool = await startFakePool({ notification: job('live2'), difficulty: NO_SHARE_DIFFICULTY });
    let stopSentAt = 0;
    try {
        const { exitCode, messages } = await runWorker({
            pool,
            cpuLimit: 1,
            onMessage(message, worker) {
                if (message.type !== 'hashrate' || stopSentAt) return;
                stopSentAt = Date.now();
                worker.postMessage({ type: 'stop' });
            },
        });
        const waitedMs = Date.now() - stopSentAt;
        assert.strictEqual(messages.at(-1).type, 'stopped');
        assert.strictEqual(exitCode, 0);
        assert.ok(waitedMs < PROMPT_EXIT_MS, `the thread took ${waitedMs} ms to end after the stop request`);
    } finally {
        await pool.close();
    }
}

module.exports = async function run() {
    await minesAShareAndStopsCleanly();
    await stopsAtOnceWhileItRests();
    process.stdout.write('  pool-integration: real thread + TCP: handshake, verified share, acceptance, '
        + 'clean stop while working and while resting\n');
};
