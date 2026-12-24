// Connection lifecycle of the real worker: reconnect backoff, dead-connection
// detection, handshake and share timeouts, and survival of hostile input.
const assert = require('assert');
const createWorker = require('./worker-harness');
const { job } = createWorker;

const never = () => Buffer.alloc(32, 0xff);
const always = () => Buffer.alloc(32);
const keepAlive = { method: 'mining.set_difficulty', params: [1] };

module.exports = function run() {
    const failures = [];
    function check(name, test) {
        try { test(); process.stdout.write(`  reconnect: ${name}\n`); }
        catch (error) { failures.push(`${name}: ${error.stack}`); }
    }

    check('auto-reconnect survives repeated TCP failures and backs off to 60 s', () => {
        const worker = createWorker();
        const delays = [];
        for (let attempt = 0; attempt < 7; attempt++) {
            const socket = worker.sockets.at(-1);
            // Node emits 'error' then 'close'; the connect callback never runs.
            socket.emit('error', { message: 'connect ECONNREFUSED 127.0.0.1:3333', code: 'ECONNREFUSED' });
            socket.emit('close');
            assert.strictEqual(worker.named('reconnect').length, 1, 'exactly one reconnect is pending');
            delays.push(worker.fire('reconnect').delay);
        }
        assert.deepStrictEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000, 60000]);
        assert.strictEqual(worker.sockets.length, 8);
        assert.ok(worker.sockets.slice(0, 7).every(socket => socket.destroyed), 'old sockets are destroyed');
        const errors = worker.ofType('error');
        assert.strictEqual(errors.length, 7);
        assert.strictEqual(errors[0].code, 'SOCKET');
        assert.strictEqual(errors[0].errno, 'ECONNREFUSED');
        assert.strictEqual(worker.ofType('state').filter(m => m.state === 'disconnected')[1].retryInMs, 10000);
    });

    check('a working session resets the backoff', () => {
        const worker = createWorker({ hash: never });
        worker.sockets[0].emit('close');
        assert.strictEqual(worker.fire('reconnect').delay, 5000);
        worker.sockets[1].emit('close');
        assert.strictEqual(worker.fire('reconnect').delay, 10000);
        const socket = worker.login();
        socket.feed(job());
        socket.emit('close');
        assert.strictEqual(worker.fire('reconnect').delay, 5000);
    });

    check('TCP keepalive and no-delay are enabled on every socket', () => {
        const worker = createWorker();
        worker.sockets[0].emit('close');
        worker.fire('reconnect');
        for (const socket of worker.sockets) {
            assert.deepStrictEqual(socket.options,
                { encoding: 'utf8', keepAlive: { enable: true, delay: 30000 }, noDelay: true });
        }
    });

    check('the watchdog reconnects when the pool goes silent for 90 s', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job());
        for (let i = 0; i < 5; i++) worker.fire('watchdog'); // 75 s of silence
        assert.ok(!socket.destroyed);
        socket.feed(keepAlive); // any line from the pool restarts the count
        for (let i = 0; i < 5; i++) worker.fire('watchdog'); // 75 s since that line
        assert.ok(!socket.destroyed, 'data from the pool keeps the session alive');
        worker.fire('watchdog'); // 90 s
        assert.ok(socket.destroyed, 'a silent connection is closed even though TCP reported nothing');
        assert.strictEqual(worker.ofType('error').at(-1).code, 'POOL_SILENT');
        assert.strictEqual(worker.states().at(-1), 'disconnected');
        assert.strictEqual(worker.named('reconnect').length, 1);
        assert.strictEqual(worker.named('watchdog').length, 0, 'the old watchdog is gone');
        worker.drain();
        assert.strictEqual(worker.named('resumeMining').length, 0, 'the dead session stops hashing');
    });

    check('a pool that never answers the handshake is dropped after 30 s', () => {
        const worker = createWorker();
        const socket = worker.sockets[0];
        socket.connected(); // TCP is up, but mining.subscribe gets no answer
        worker.fire('watchdog');
        assert.ok(!socket.destroyed);
        worker.fire('watchdog');
        assert.ok(socket.destroyed);
        assert.strictEqual(worker.ofType('error').at(-1).code, 'HANDSHAKE_TIMEOUT');
        assert.strictEqual(worker.named('reconnect').length, 1);
    });

    check('a share with no answer is reported as unknown after 60 s', () => {
        const worker = createWorker({ hash: always });
        const socket = worker.login();
        socket.feed(job());
        const { id } = worker.ofType('share_submitted')[0];
        for (let i = 0; i < 3; i++) {
            worker.fire('watchdog');
            socket.feed(keepAlive);
        }
        assert.strictEqual(worker.ofType('share_unknown').length, 0, 'still waiting at 45 s');
        worker.fire('watchdog');
        assert.deepStrictEqual(worker.ofType('share_unknown'),
            [{ type: 'share_unknown', id, reason: 'timeout', blockCandidate: true }]);
        socket.feed({ id, result: true, error: null });
        assert.strictEqual(worker.ofType('share_accepted').length, 0, 'a settled share is not reported twice');
    });

    check('shares still waiting when the connection drops are reported as unknown', () => {
        const worker = createWorker({ hash: always });
        const socket = worker.login();
        socket.feed(job());
        socket.emit('close');
        const unknown = worker.ofType('share_unknown');
        assert.strictEqual(unknown.length, 1);
        assert.strictEqual(unknown[0].reason, 'disconnected');
        assert.strictEqual(unknown[0].id, worker.ofType('share_submitted')[0].id);
    });

    check('an endless line without a newline forces a reconnect', () => {
        const worker = createWorker();
        const socket = worker.login();
        socket.raw('x'.repeat(1000001));
        assert.ok(socket.destroyed);
        assert.strictEqual(worker.ofType('error').at(-1).code, 'OVERSIZED_MESSAGE');
        assert.strictEqual(worker.named('reconnect').length, 1);
    });

    check('garbage lines are survived and reported once per connection', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        for (const line of ['not json', 'null', '42', '"text"', '[]', '{}', '{"method":5}', '{"id":7}', '\r', '   ']) {
            socket.raw(`${line}\n`);
        }
        const errors = worker.ofType('error');
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].code, 'PROTOCOL');
        // A message split across two TCP chunks is reassembled.
        const text = `${JSON.stringify(job())}\n`;
        socket.raw(text.slice(0, 57));
        assert.ok(!worker.states().includes('mining'));
        socket.raw(text.slice(57));
        worker.drain();
        assert.strictEqual(worker.states().at(-1), 'mining', 'the session still works afterwards');
        assert.strictEqual(worker.ofType('error').length, 1);
    });

    check('a refused or malformed subscription is retried', () => {
        const worker = createWorker();
        const answers = [
            { id: 1, result: null, error: [20, 'Pool is full', null] },
            { id: 1, result: [[], 'zz', 8], error: null },
            { id: 1, result: [[], 'abcd1234', 9], error: null },
            { id: 1, result: 'nonsense', error: null },
        ];
        for (const answer of answers) {
            const socket = worker.sockets.at(-1);
            socket.connected();
            socket.feed(answer);
            assert.ok(socket.destroyed, JSON.stringify(answer));
            assert.strictEqual(worker.ofType('error').at(-1).code, 'SUBSCRIBE_FAILED');
            assert.strictEqual(socket.writes.filter(m => m.method === 'mining.authorize').length, 0);
            worker.fire('reconnect');
        }
        assert.match(worker.ofType('error')[0].message, /Pool is full/);
        assert.strictEqual(worker.ofType('fatal').length, 0, 'the worker keeps trying');
    });

    // ckpool checks an address by asking its own bitcoin node, and reads no
    // answer as "invalid". So a refusal is not the end: it is tried again.
    check('a refused address is tried again, more slowly each time', () => {
        const worker = createWorker({ hash: never });
        // The two forms live ckpool answers with: a plain string, and nothing at all.
        const answers = [
            { result: false, error: 'Invalid bitcoin address', id: 2 },
            { result: false, error: null, id: 2 },
            { result: null, error: [24, 'Unauthorized worker', null], id: 2 },
            { result: false, error: 'Invalid bitcoin address', id: 2 },
            { result: false, error: 'Invalid bitcoin address', id: 2 },
        ];
        const waits = [];
        answers.forEach((answer, index) => {
            const socket = worker.subscribe();
            socket.feed(answer);
            assert.ok(socket.destroyed, 'the connection is closed');
            assert.deepStrictEqual(worker.timers.map((timer) => timer.name), ['reconnect'], 'only the next attempt is pending');
            const waiting = worker.ofType('state').at(-1);
            assert.deepStrictEqual([waiting.state, waiting.reason, waiting.refusals], ['disconnected', 'sign-in refused', index + 1]);
            waits.push(waiting.retryInMs);
            // Work that arrives for the dead session is never mined.
            socket.feed(job());
            worker.drain();
            assert.strictEqual(worker.immediates.length, 0);
            assert.strictEqual(worker.fire('reconnect').delay, waiting.retryInMs);
        });
        assert.deepStrictEqual(waits.map((ms) => ms / 60000), [1, 5, 15, 30, 30]);
        assert.strictEqual(worker.ofType('fatal').length, 0, 'the worker keeps trying');
        const errors = worker.ofType('error');
        assert.deepStrictEqual(errors.map((error) => error.code), Array(5).fill('AUTH_FAILED'));
        assert.deepStrictEqual(errors.slice(0, 3).map((error) => error.message),
            ['Invalid bitcoin address', 'the pool did not accept the wallet address', 'Unauthorized worker']);
    });

    check('an accepted sign-in ends the run of refusals', () => {
        const worker = createWorker({ hash: never });
        const refuse = () => {
            worker.subscribe().feed({ result: false, error: 'Invalid bitcoin address', id: 2 });
            return worker.fire('reconnect').delay;
        };
        assert.deepStrictEqual([refuse(), refuse()], [60000, 300000]);
        const socket = worker.login();
        socket.feed(job());
        worker.drain();
        assert.strictEqual(worker.states().at(-1), 'mining');
        socket.emit('close');
        assert.strictEqual(worker.fire('reconnect').delay, 5000, 'a lost connection waits as always');
        assert.strictEqual(refuse(), 60000, 'and a later refusal starts from the short wait again');
    });

    check('a stop request during the wait after a refusal leaves nothing behind', () => {
        const worker = createWorker();
        worker.subscribe().feed({ result: false, error: 'Invalid bitcoin address', id: 2 });
        worker.send({ type: 'stop' });
        assert.deepStrictEqual(worker.timers, []);
        assert.strictEqual(worker.messages.at(-1).type, 'stopped');
    });

    assert.strictEqual(failures.length, 0, failures.join('\n'));
};
