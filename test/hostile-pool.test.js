// The real worker against a pool that means harm, or against somebody on the
// network path who writes lines into the plaintext connection. Each case is a
// thing such a party can send at no cost to itself.
//
// The worker harness plays a stand-in pool, which may hand out easy work.
// Here the worker gets the limits it has in a packaged app: `easyWork: false`.
const assert = require('assert');
const createWorker = require('./worker-harness');
const { nbitsToTarget, targetToDifficulty } = require('../lib/hash-utils');
const { createLineBudget, MAX_DIFFICULTY } = require('../lib/stratum-protocol');
const { job } = createWorker;

const never = () => Buffer.alloc(32, 0xff);
const always = () => Buffer.alloc(32);
const strict = (options = {}) => createWorker({ hash: never, ...options, workerData: { easyWork: false, ...options.workerData } });
const notice = (text) => ({ id: null, method: 'client.show_message', params: [text] });
// nBits for a difficulty of about 1.1e14, the size mainnet had in 2025.
const MAINNET_NBITS = '17028c61';
const realJob = (id, nbits = MAINNET_NBITS) => {
    const notification = job(id);
    notification.params[6] = nbits;
    return notification;
};
const difficultyOf = (nbits) => targetToDifficulty(nbitsToTarget(Buffer.from(nbits, 'hex')));

module.exports = function run() {
    const failures = [];
    function check(name, test) {
        try { test(); process.stdout.write(`  hostile-pool: ${name}\n`); }
        catch (error) { failures.push(`${name}: ${error.stack}`); }
    }

    check('the line limit lets a burst through, then one line a second', () => {
        const take = createLineBudget({ burst: 3, perSecond: 2 });
        assert.deepStrictEqual([0, 0, 0, 0].map(take), [true, true, true, false]);
        assert.strictEqual(take(400), false, '0.8 of a line is not a line');
        assert.strictEqual(take(500), true);
        assert.strictEqual(take(500), false);
        assert.deepStrictEqual([60000, 60000, 60000, 60000].map(take), [true, true, true, false], 'a long rest fills it, and no more');
        // A clock that is set back takes nothing away and gives nothing.
        assert.strictEqual(take(1000), false);
        assert.strictEqual(take(1500), true);
    });

    check('a pool that sends too many lines is dropped for a minute', () => {
        const worker = strict();
        const socket = worker.login(); // two lines
        for (let line = 3; line <= 30; line++) socket.feed(notice(`message ${line}`));
        assert.strictEqual(worker.ofType('notice').length, 28, 'the burst a pool is allowed');
        assert.strictEqual(worker.ofType('error').length, 0);
        socket.feed(notice('one too many'));
        assert.deepStrictEqual(worker.ofType('error'),
            [{ type: 'error', code: 'POOL_FLOOD', message: 'The pool sent more lines than a pool has reason to' }]);
        assert.ok(socket.destroyed);
        assert.strictEqual(worker.ofType('notice').length, 28, 'the line over the limit is not handled');
        const waiting = worker.ofType('state').at(-1);
        assert.deepStrictEqual([waiting.state, waiting.reason, waiting.retryInMs], ['disconnected', 'too many lines', 60000]);
        // Whatever else was in the same packet is dropped with the connection.
        socket.raw(`${JSON.stringify(notice('late'))}\n`.repeat(50));
        assert.strictEqual(worker.messages.at(-1), waiting);

        // The next connection starts with a full allowance.
        worker.fire('reconnect');
        const next = worker.login();
        for (let line = 3; line <= 30; line++) next.feed(notice(`again ${line}`));
        assert.strictEqual(worker.ofType('error').length, 1);
    });

    check('a flood stops at the limit, however fast it comes', () => {
        const worker = strict();
        const socket = worker.login();
        // Two lines that each change the difficulty: every one is news for the window.
        const pair = `${JSON.stringify({ method: 'mining.set_difficulty', params: [1] })}\n`
            + `${JSON.stringify({ method: 'mining.set_difficulty', params: [2] })}\n`;
        // 40,000 lines, in packets of the size a socket delivers (under 64 KiB).
        for (let packet = 0; packet < 40; packet++) socket.raw(pair.repeat(500));
        assert.ok(worker.messages.length < 40, `the main process got ${worker.messages.length} messages for 40,000 lines`);
        assert.strictEqual(worker.ofType('error').at(-1).code, 'POOL_FLOOD');
        assert.strictEqual(worker.ofType('error').length, 1);
    });

    check('the traffic of a real pool never comes near the limit', () => {
        const worker = strict();
        const socket = worker.login();
        socket.feed({ method: 'mining.set_difficulty', params: [1] });
        // ckpool: new work every 5 to 30 seconds. Here: every 5 seconds for a day,
        // with a burst of 10 lines every ten minutes on top.
        for (let tick = 1; tick <= 17280; tick++) {
            worker.advance(5000);
            socket.feed(realJob(`job${tick}`));
            if (tick % 120 === 0) for (let extra = 0; extra < 10; extra++) socket.feed({ method: 'mining.set_difficulty', params: [1] });
        }
        assert.deepStrictEqual(worker.ofType('error'), []);
        assert.strictEqual(socket.destroyed, undefined);
    });

    check('a stand-in pool is not limited', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        for (let line = 0; line < 5000; line++) socket.feed(notice(`message ${line}`));
        assert.strictEqual(worker.ofType('notice').length, 5000);
    });

    check('the same pool message again is not passed on again', () => {
        const worker = strict();
        const socket = worker.login();
        for (const text of ['Maintenance at noon', 'Maintenance at noon', ' Maintenance  at noon\n', 'Back again', 'Maintenance at noon']) {
            socket.feed(notice(text));
        }
        assert.deepStrictEqual(worker.ofType('notice').map((message) => message.message),
            ['Maintenance at noon', 'Back again', 'Maintenance at noon']);
        // A new connection may say it once more.
        socket.emit('close');
        worker.fire('reconnect');
        worker.login().feed(notice('Maintenance at noon'));
        assert.strictEqual(worker.ofType('notice').length, 4);
    });

    // Whoever writes the work decides its nBits. With an easy one, every share
    // would be announced as a possible block.
    check('work for a block far easier than Bitcoin\'s is refused', () => {
        assert.ok(difficultyOf(MAINNET_NBITS) > 1e14, 'premise: a mainnet difficulty');
        // [nBits, refused]: difficulty 1; 16307 (2010); just under and just over 1e12.
        const cases = [['1d00ffff', true], ['1b0404cb', true], ['18011979', true], ['18011978', false], [MAINNET_NBITS, false]];
        assert.ok(difficultyOf('18011979') < 1e12 && difficultyOf('18011978') > 1e12, 'premise: the two sides of the floor');
        for (const [nbits, refused] of cases) {
            const worker = strict({ hash: always });
            const socket = worker.login();
            socket.feed(realJob('work', nbits));
            worker.drain();
            const label = `nBits ${nbits} (difficulty ${difficultyOf(nbits).toExponential(2)})`;
            if (!refused) {
                assert.strictEqual(worker.states().at(-1), 'mining', label);
                assert.strictEqual(worker.ofType('error').length, 0, label);
                continue;
            }
            assert.deepStrictEqual(worker.ofType('error'), [{
                type: 'error', code: 'BAD_JOB',
                message: 'The pool sent work that is malformed: its block difficulty is far below Bitcoin\'s',
            }], label);
            assert.ok(!worker.states().includes('mining'), label);
            assert.strictEqual(worker.ofType('share_submitted').length, 0, `${label}: nothing is hashed, nothing is announced`);
        }
    });

    check('refused easy work ends the work in progress, and real work goes on', () => {
        const worker = strict();
        const socket = worker.login();
        socket.feed(realJob('real'));
        worker.drain();
        assert.strictEqual(worker.states().at(-1), 'mining');
        socket.feed(realJob('easy', '1d00ffff'));
        assert.strictEqual(worker.states().at(-1), 'authorized', 'the pool said the old work is void (clean job)');
        worker.drain();
        assert.strictEqual(worker.named('resumeMining').length, 0);
        socket.feed(realJob('real-again'));
        assert.strictEqual(worker.states().at(-1), 'mining');
    });

    check('with real work a share is a share, not a block', () => {
        const worker = strict({ hash: () => Buffer.concat([Buffer.alloc(27, 0xff), Buffer.alloc(5)]) }); // difficulty 256
        const socket = worker.login();
        socket.feed(realJob('real'));
        const [submitted] = worker.ofType('share_submitted');
        assert.ok(submitted, 'premise: the hash is a share');
        assert.strictEqual(submitted.blockCandidate, false);
    });

    // Whoever writes the difficulty decides which hashes are sent. With one
    // that is harder than the block itself, the hash that wins the block
    // would stay on this computer.
    check('a hash that makes a block is sent, whatever difficulty was asked for', () => {
        const blockTarget = nbitsToTarget(Buffer.from(MAINNET_NBITS, 'hex'));
        const hashOf = (value) => Buffer.from(value.toString(16).padStart(64, '0'), 'hex').reverse();
        const submits = (socket) => socket.writes.filter((message) => message.method === 'mining.submit');
        for (const asked of [1e15, 1e19, 1e290]) {
            const worker = strict({ hash: () => hashOf(blockTarget) });
            const socket = worker.login();
            socket.feed({ id: null, method: 'mining.set_difficulty', params: [asked] });
            socket.feed(realJob('real'));
            const [share] = worker.ofType('share_submitted');
            assert.ok(share, `difficulty ${asked}: the winning hash was not sent`);
            assert.strictEqual(share.blockCandidate, true);
            assert.strictEqual(submits(socket).length, 1);
            // The figure for the window is one it can print.
            assert.strictEqual(worker.ofType('difficulty').at(-1).difficulty, Math.min(asked, MAX_DIFFICULTY));
        }
        // One above the block target is no block, and at that difficulty no share.
        const worker = strict({ hash: () => hashOf(blockTarget + 1n) });
        const socket = worker.login();
        socket.feed({ id: null, method: 'mining.set_difficulty', params: [1e15] });
        socket.feed(realJob('real'));
        worker.drain();
        assert.deepStrictEqual([worker.ofType('share_submitted'), submits(socket)], [[], []]);
        // At a difficulty a pool really uses, the share target is the pool's.
        const usual = strict({ hash: () => hashOf(blockTarget + 1n) });
        usual.login().feed(realJob('real'));
        assert.strictEqual(usual.ofType('share_submitted')[0].blockCandidate, false);
    });

    // A fault of the app's own in handling the pool's work: the work is lost
    // like work that was refused, and is counted like it.
    check('an internal error that repeats is said once, and once more when it lasts', () => {
        let broken = false;
        const helpers = require('../lib/hash-utils');
        const worker = strict({
            hashUtils: {
                nbitsToTarget(...args) {
                    if (broken) throw new Error('target fault');
                    return helpers.nbitsToTarget(...args);
                },
            },
        });
        const socket = worker.login();
        broken = true;
        for (let count = 0; count < 5; count++) socket.feed(realJob(`doomed-${count}`));
        const fault = { type: 'error', code: 'INTERNAL', message: 'Could not handle a pool message: target fault' };
        assert.deepStrictEqual(worker.ofType('error'), [fault, { ...fault, lasting: true }]);
        socket.emit('close');
        worker.fire('reconnect');
        worker.login().feed(realJob('doomed-again'));
        assert.deepStrictEqual(worker.ofType('error').slice(2), [fault], 'a new connection may report it once more');
    });

    assert.strictEqual(failures.length, 0, failures.join('\n'));
};
