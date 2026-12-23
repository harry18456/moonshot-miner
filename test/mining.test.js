// Mining loop timing of the real worker: the CPU limit and hashrate reporting.
// The harness clock advances 10 microseconds per hash, so one 10,000-hash sweep
// is exactly 100 ms of "work".
const assert = require('assert');
const createWorker = require('./worker-harness');
const { job } = createWorker;

const never = () => Buffer.alloc(32, 0xff);
const rates = worker => worker.ofType('hashrate').map(message => message.hashrate);

module.exports = function run() {
    const failures = [];
    function check(name, test) {
        try { test(); process.stdout.write(`  mining: ${name}\n`); }
        catch (error) { failures.push(`${name}: ${error.stack}`); }
    }

    check('the CPU limit sets the pause after each sweep', () => {
        // limit % -> pause that makes 100 ms of work that share of the cycle
        for (const [cpuLimit, pause] of [[100, 0], [50, 100], [25, 300], [10, 900], [1, 9900]]) {
            const worker = createWorker({ cpuLimit, hash: never });
            worker.login().feed(job());
            worker.drain();
            assert.strictEqual(worker.named('resumeMining')[0].delay, pause, `cpuLimit ${cpuLimit}`);
        }
    });

    check('a missing or invalid CPU limit falls back to 50 %', () => {
        for (const cpuLimit of [undefined, null, 'fast', NaN]) {
            const worker = createWorker({ hash: never, workerData: { cpuLimit } });
            worker.login().feed(job());
            worker.drain();
            assert.strictEqual(worker.named('resumeMining')[0].delay, 100, String(cpuLimit));
        }
    });

    check('the pause is capped so a slow machine still reports', () => {
        // 10 ms per hash: one sweep is 100 s of work; 1 % would mean a 2.75 h pause.
        const worker = createWorker({ cpuLimit: 1, hash: never, microsPerHash: 10000 });
        worker.login().feed(job());
        worker.drain();
        assert.strictEqual(worker.named('resumeMining')[0].delay, 60000);
    });

    check('hashrate is reported at once, then about once per second', () => {
        const worker = createWorker({ cpuLimit: 50, hash: never });
        worker.login().feed(job());
        worker.drain();
        // 10,000 hashes per 200 ms cycle (100 ms work + 100 ms pause).
        assert.deepStrictEqual(rates(worker), [50000], 'the first figure does not wait a second');
        for (let sweep = 0; sweep < 4; sweep++) {
            worker.fire('resumeMining');
            worker.drain();
        }
        assert.strictEqual(rates(worker).length, 1, 'not one message per sweep');
        worker.fire('resumeMining');
        worker.drain();
        assert.deepStrictEqual(rates(worker), [50000, 50000]);
    });

    check('the sustained rate reflects the CPU limit', () => {
        const worker = createWorker({ cpuLimit: 10, hash: never });
        worker.login().feed(job());
        worker.drain();
        assert.deepStrictEqual(rates(worker), [10000], '10 % of the 100,000 H/s the fake CPU can do');
    });

    check('hashrate reporting restarts after a reconnect', () => {
        const worker = createWorker({ cpuLimit: 50, hash: never });
        const first = worker.login();
        first.feed(job());
        worker.drain();
        first.emit('close');
        worker.fire('reconnect');
        worker.login().feed(job());
        worker.drain();
        assert.deepStrictEqual(rates(worker), [50000, 50000], 'the new session reports its first sweep at once');
    });

    check('a sweep abandoned for new work still counts its hashes', () => {
        const worker = createWorker({ cpuLimit: 100, hash: never });
        const socket = worker.login();
        socket.feed(job()); // 2,000 hashes run before the next line is read
        socket.feed(job('job2', { clean: false }));
        worker.drain();
        // 2,000 hashes in 20 ms, reported when the sweep was abandoned.
        assert.strictEqual(rates(worker)[0], 100000);
    });

    assert.strictEqual(failures.length, 0, failures.join('\n'));
};
