// Protocol behaviour of the real worker, driven through an in-memory socket.
const assert = require('assert');
const crypto = require('crypto');
const createWorker = require('./worker-harness');
const { job, output, WALLET, WALLET_SCRIPT, OTHER_SCRIPT, EXTRANONCE1 } = createWorker;

const diff1 = BigInt('0x00000000ffff0000000000000000000000000000000000000000000000000000');
const digest = buffer => crypto.createHash('sha256').update(buffer).digest();
const hash256 = buffer => digest(digest(buffer));
const numericHash = buffer => BigInt('0x' + Buffer.from(buffer).reverse().toString('hex'));
const hashOf = value => Buffer.from(value.toString(16).padStart(64, '0'), 'hex').reverse();
const never = () => Buffer.alloc(32, 0xff);
const submits = socket => socket.writes.filter(m => m.method === 'mining.submit');
// Work that pays everything to somebody else, and what the worker says about it.
const thief = id => job(id, { outputs: [output(312500000, OTHER_SCRIPT)] });
const THEFT = { type: 'error', code: 'PAYOUT_MISMATCH', message: 'The pool sent work that does not pay your wallet address', percent: 0 };
const lasting = worker => worker.ofType('error').filter(error => error.lasting === true);
const TEN_MINUTES = 10 * 60 * 1000;

// Pool-side reconstruction deliberately does not import the miner's serializers.
function poolHeader(notification, extraNonce2, nonce) {
    const p = notification.params;
    let root = hash256(Buffer.from(p[2] + EXTRANONCE1 + extraNonce2 + p[3], 'hex'));
    for (const branch of p[4]) root = hash256(Buffer.concat([root, Buffer.from(branch, 'hex')]));
    const header = Buffer.alloc(80);
    header.writeUInt32LE(parseInt(p[5], 16), 0);
    Buffer.from(p[1], 'hex').swap32().copy(header, 4);
    root.copy(header, 36);
    header.writeUInt32LE(parseInt(p[7], 16), 68);
    header.writeUInt32LE(parseInt(p[6], 16), 72);
    header.writeUInt32LE(nonce, 76);
    return header;
}

module.exports = function run() {
    const failures = [];
    function check(name, test) {
        try { test(); process.stdout.write(`  stratum: ${name}\n`); }
        catch (error) { failures.push(`${name}: ${error.stack}`); }
    }

    check('the handshake names the app version and asks for difficulty 1', () => {
        const worker = createWorker({ workerData: { appVersion: '9.8.7' } });
        const socket = worker.login();
        assert.deepStrictEqual(socket.writes[0], { id: 1, method: 'mining.subscribe', params: ['MoonshotMiner/9.8.7'] });
        assert.deepStrictEqual(socket.writes[1], { id: 2, method: 'mining.authorize', params: [WALLET, 'x'] });
        assert.deepStrictEqual(socket.writes[2], { id: 3, method: 'mining.suggest_difficulty', params: [1] });
        assert.strictEqual(socket.host, 'stratum.ckpool.org');
        assert.strictEqual(socket.port, 3333);
        assert.deepStrictEqual(worker.states(), ['connecting', 'connected', 'authorized']);
    });

    check('a CPU limit of 100 schedules zero sleep', () => {
        const worker = createWorker({ cpuLimit: 100, hash: never });
        worker.login().feed(job());
        worker.drain();
        assert.strictEqual(worker.named('resumeMining').at(-1).delay, 0);
    });

    check('difficulty changes apply to the next job, not the current sweep', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => {
            hashes++;
            // Too hard for difficulty 2, valid at difficulty 1.
            return hashOf(hashes <= 2000 ? (1n << 256n) - 1n : diff1 * 3n / 4n);
        } });
        const socket = worker.login();
        // For a block that is harder than both: a hash that makes the block
        // is sent at any share difficulty.
        const work = (id) => {
            const notification = job(id);
            notification.params[6] = '1c00ffff'; // block difficulty 256
            return notification;
        };
        socket.feed(work('job1'));
        socket.feed({ method: 'mining.set_difficulty', params: [2] });
        worker.drain();
        assert.strictEqual(submits(socket).length, 1);
        socket.feed(work('job2'));
        worker.fire('resumeMining');
        worker.drain();
        assert.strictEqual(submits(socket).length, 1);
        assert.deepStrictEqual(worker.ofType('difficulty').map(m => m.difficulty), [2]);
    });

    check('clean work with a reused job ID cancels the previous header', () => {
        const headers = [];
        const worker = createWorker({ hash: header => {
            headers.push(Buffer.from(header));
            return never();
        } });
        const socket = worker.login();
        socket.feed(job());
        const changed = job();
        changed.params[7] = '5e9e7c01';
        socket.feed(changed);
        worker.drain();
        assert.strictEqual(headers[2000].readUInt32LE(68), parseInt(changed.params[7], 16));
    });

    check('successive sweeps never hash the same header again', () => {
        const seen = new Set();
        let duplicates = 0;
        const worker = createWorker({ hash: header => {
            const hex = header.toString('hex');
            if (seen.has(hex)) duplicates++;
            seen.add(hex);
            return never();
        } });
        worker.login().feed(job());
        worker.drain();
        worker.fire('resumeMining');
        worker.drain();
        assert.strictEqual(duplicates, 0);
        assert.strictEqual(seen.size, 20000);
    });

    check('real SHA-256 shares reconstruct at the pool and await acceptance', () => {
        const worker = createWorker();
        const socket = worker.subscribe();
        const notification = job();
        const target = diff1 * 100000000n; // difficulty 1e-8
        let expectedNonce = 0;
        while (numericHash(hash256(poolHeader(notification, '0000000000000000', expectedNonce))) > target) {
            assert.ok(++expectedNonce < 10000, 'fixture must find a share in one sweep');
        }
        socket.feed({ method: 'mining.set_difficulty', params: [1e-8] });
        socket.feed(notification);
        assert.strictEqual(worker.named('resumeMining').length + worker.immediates.length, 0,
            'do not mine before authorization');
        socket.feed({ id: 2, result: true });
        worker.drain();
        const share = submits(socket)[0];
        assert.ok(share, 'share must be submitted');
        assert.deepStrictEqual(share.params, [WALLET, 'job1', '0000000000000000',
            notification.params[7], expectedNonce.toString(16).padStart(8, '0')]);
        const submitted = worker.ofType('share_submitted')[0];
        assert.strictEqual(submitted.id, share.id);
        assert.strictEqual(submitted.blockCandidate, false, 'a share far above the network target is no block');
        assert.strictEqual(submitted.hash,
            Buffer.from(hash256(poolHeader(notification, '0000000000000000', expectedNonce))).reverse().toString('hex'));
        // The log gets everything that identifies this exact proof of work.
        assert.strictEqual(submitted.extraNonce2, share.params[2]);
        assert.strictEqual(submitted.ntime, share.params[3]);
        assert.strictEqual(submitted.nonce, share.params[4]);
        assert.strictEqual(worker.ofType('share_accepted').length, 0, 'submission is not acceptance');
        socket.feed({ id: share.id, result: true, error: null });
        assert.strictEqual(worker.ofType('share_accepted').length, 1);
        worker.fire('resumeMining');
        worker.drain();
        const second = submits(socket)[1];
        assert.ok(second, 'a second share must be found');
        assert.strictEqual(second.params[2], '0000000000000000');
        assert.ok(parseInt(second.params[4], 16) > expectedNonce, 'resume after the submitted nonce');
        assert.ok(numericHash(hash256(poolHeader(notification, second.params[2], parseInt(second.params[4], 16)))) <= target);
        // Live ckpool rejects with result null and the reason in an array.
        socket.feed({ result: null, error: [23, 'Above target', null], id: second.id });
        const rejected = worker.ofType('share_rejected');
        assert.strictEqual(rejected.length, 1);
        assert.strictEqual(rejected[0].reason, 'Above target');
        assert.strictEqual(rejected[0].code, 23);
        assert.strictEqual(worker.ofType('share_accepted').length, 1);
        // A late duplicate answer for a settled share is ignored.
        socket.feed({ id: second.id, result: true, error: null });
        assert.strictEqual(worker.ofType('share_accepted').length, 1);
    });

    // Stratum is plaintext: anyone on the path could send this line.
    check('work easier than difficulty 1 is mined at difficulty 1', () => {
        for (const easyWork of [undefined, false, 0, 'yes', null]) {
            const worker = createWorker({ workerData: { easyWork }, hash: () => hashOf(diff1 + 1n) });
            const socket = worker.login();
            socket.feed({ method: 'mining.set_difficulty', params: [1e-30] });
            socket.feed(job());
            worker.drain();
            assert.deepStrictEqual(worker.ofType('difficulty'), [{ type: 'difficulty', difficulty: 1 }], String(easyWork));
            assert.strictEqual(submits(socket).length, 0, 'a hash just above the difficulty-1 target is not a share');
            socket.feed({ method: 'mining.set_difficulty', params: [4] });
            assert.strictEqual(worker.ofType('difficulty').at(-1).difficulty, 4, 'harder work is taken as it comes');
        }
    });

    check('reconnect invalidates queued mining callbacks', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const first = worker.login();
        first.feed({ method: 'mining.set_difficulty', params: [1e-8] });
        first.feed(job());
        first.emit('close');
        worker.fire('reconnect');
        worker.login().feed(job());
        worker.drain();
        assert.strictEqual(hashes, 12000, 'only the new session may finish a sweep');
        assert.strictEqual(worker.named('resumeMining').length, 1);
    });

    check('reconnect does not inherit the previous connection difficulty', () => {
        const worker = createWorker({ hash: () => hashOf(diff1 * 3n / 4n) });
        const first = worker.subscribe();
        first.feed({ method: 'mining.set_difficulty', params: [2] });
        first.emit('close');
        worker.fire('reconnect');
        const second = worker.login();
        second.feed(job());
        worker.drain();
        assert.ok(submits(second).length > 0);
    });

    check('nonce overflow rolls all eight extraNonce2 bytes and rebuilds the coinbase', () => {
        const headers = [];
        const worker = createWorker({ hash: header => {
            headers.push(Buffer.from(header));
            return Buffer.alloc(32); // force a share to inspect submission bytes
        } });
        const socket = worker.subscribe();
        const notification = job();
        socket.feed(notification);
        worker.setCursor(0xffffffff, 0x01020304050607ffn);
        socket.feed({ id: 2, result: true });
        worker.fire('resumeMining');
        const shares = submits(socket);
        assert.strictEqual(shares[0].params[2], '01020304050607ff');
        assert.strictEqual(shares[0].params[4], 'ffffffff');
        assert.strictEqual(shares[1].params[2], '0102030405060800');
        assert.strictEqual(shares[1].params[4], '00000000');
        assert.deepStrictEqual(headers[0], poolHeader(notification, shares[0].params[2], 0xffffffff));
        assert.deepStrictEqual(headers[1], poolHeader(notification, shares[1].params[2], 0));
    });

    check('an invalid configured address never connects', () => {
        // The last one is well-formed, but anyone could spend what it receives.
        for (const walletAddress of ['not-an-address', '', undefined, 'bc1pfeessrawgf']) {
            const worker = createWorker({ workerData: { walletAddress } });
            assert.strictEqual(worker.sockets.length, 0, String(walletAddress));
            assert.strictEqual(worker.ofType('fatal').length, 1);
            assert.strictEqual(worker.ofType('fatal')[0].code, 'INVALID_WALLET');
            assert.strictEqual(worker.timers.length + worker.immediates.length, 0, 'nothing is left running');
        }
    });

    check('pool calls that reuse id 1 or 2 are not taken for our answers', () => {
        const worker = createWorker({ hash: never, workerData: { appVersion: '1.2.3' } });
        const socket = worker.login();
        socket.feed({ id: 2, method: 'client.get_version', params: [] });
        assert.deepStrictEqual(socket.writes.at(-1), { id: 2, result: 'MoonshotMiner/1.2.3', error: null });
        assert.strictEqual(worker.ofType('error').length, 0, 'not read as a failed authorization');
        socket.feed({ ...job(), id: 1 });
        worker.drain();
        assert.deepStrictEqual(worker.states().at(-1), 'mining', 'a notify with an id is still work');
        // A repeated subscribe answer must not swap the extranonce under a live job.
        socket.feed({ id: 1, result: [[], 'ffffffff', 4], error: null });
        assert.strictEqual(socket.writes.filter(m => m.method === 'mining.authorize').length, 1);
    });

    check('work that pays another address is refused, then good work is mined', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const socket = worker.login();
        socket.feed(thief('thief'));
        assert.deepStrictEqual(worker.ofType('error'), [THEFT]);
        for (let count = 2; count <= 40; count++) {
            socket.feed(job(`thief${count}`, { outputs: [output(100, WALLET_SCRIPT), output(312500000, OTHER_SCRIPT)] }));
        }
        worker.drain();
        assert.strictEqual(hashes, 0, 'not one hash for work that pays someone else');
        // The same fault repeats with every job: it is said as a warning, and
        // once more when it turns out to last.
        assert.deepStrictEqual(worker.ofType('error'), [THEFT, { ...THEFT, lasting: true }]);
        assert.ok(!worker.states().includes('mining'));
        socket.feed(job('honest'));
        worker.drain();
        assert.strictEqual(hashes, 10000);
        assert.strictEqual(worker.states().at(-1), 'mining');
    });

    // A solo pool keeps a small fee: ckpool pays 98 % to the miner. Work that
    // pays the user less than 90 % of the block is not the work that was asked for.
    check('work must pay the user at least 90 % of the block', () => {
        const BLOCK = 312500000; // satoshi: 3.125 BTC
        const hundredth = BLOCK / 100;
        const paying = (toWallet) => job('split', { outputs: [output(toWallet, WALLET_SCRIPT), output(BLOCK - toWallet, OTHER_SCRIPT)] });
        // [paid to the user, mined, the figure the window gives when it is refused]
        const cases = [
            [BLOCK, true], [98 * hundredth, true], [90 * hundredth, true],
            [90 * hundredth - 1, false, 90], [89 * hundredth, false, 89], [50 * hundredth, false, 50], [1, false, 0], [0, false, 0],
        ];
        for (const [toWallet, mined, percent] of cases) {
            let hashes = 0;
            const worker = createWorker({ hash: () => { hashes++; return never(); } });
            worker.login().feed(paying(toWallet));
            worker.drain();
            const label = `${toWallet} of ${BLOCK} satoshi`;
            assert.strictEqual(hashes > 0, mined, label);
            assert.strictEqual(worker.states().includes('mining'), mined, label);
            assert.deepStrictEqual(worker.ofType('error'), mined ? [] : [{ ...THEFT, percent }], label);
        }
    });

    check('a payout that moves with extraNonce2 is caught before it is hashed', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const socket = worker.login();
        // The pool decides where the extranonce goes. Here it is not in the
        // scriptSig: extranonce1 is the whole script of a zero-value output and
        // extranonce2 is the VALUE of the output after it, which pays somebody
        // else. With extranonce2 = 0 everything goes to the wallet; with 1, a
        // sum 230 million times larger goes elsewhere.
        const shifty = job('shifty');
        shifty.params[2] = `0100000001${'00'.repeat(32)}ffffffff0403a0bb0dffffffff03`
            + output(312500000, WALLET_SCRIPT) + '00'.repeat(8) + '04';
        shifty.params[3] = `${(OTHER_SCRIPT.length / 2).toString(16).padStart(2, '0')}${OTHER_SCRIPT}00000000`;
        socket.feed(shifty);
        worker.drain();
        assert.strictEqual(hashes, 10000, 'with extranonce2 = 0 the job pays the wallet and is mined');
        assert.strictEqual(worker.ofType('error').length, 0);
        // The last nonce of this extranonce2: the next sweep hashes it and rolls over.
        worker.setCursor(0xffffffff, 0n);
        worker.fire('resumeMining');
        worker.drain();
        assert.strictEqual(hashes, 10001);
        worker.fire('resumeMining');
        worker.drain();
        assert.strictEqual(hashes, 10001, 'not one hash on the coinbase that pays someone else');
        const errors = worker.ofType('error');
        assert.strictEqual(errors.length, 1);
        assert.strictEqual(errors[0].code, 'PAYOUT_MISMATCH');
        assert.strictEqual(errors[0].percent, 0);
        assert.strictEqual(worker.states().at(-1), 'authorized', 'signed in, waiting for honest work');
        assert.strictEqual(worker.named('resumeMining').length, 0, 'the loop has stopped');
        assert.strictEqual(submits(socket).length, 0);
    });

    check('a rejection that gives its reason outside the error member is still explained', () => {
        const worker = createWorker({ hash: () => Buffer.alloc(32) });
        const socket = worker.login();
        socket.feed(job());
        const first = submits(socket)[0];
        socket.feed({ id: first.id, result: false, error: null, 'reject-reason': 'Stale\nshare' });
        worker.fire('resumeMining');
        const second = submits(socket)[1];
        socket.feed({ id: second.id, result: false, error: null });
        const rejected = worker.ofType('share_rejected');
        assert.deepStrictEqual(rejected.map(share => share.reason), ['Stale share', 'unknown reason']);
        assert.deepStrictEqual(rejected.map(share => share.code), [null, null]);
    });

    check('work whose coinbase cannot be parsed is refused', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const socket = worker.login();
        const broken = job();
        broken.params[3] = '00000000';
        socket.feed(broken);
        worker.drain();
        assert.strictEqual(hashes, 0);
        assert.strictEqual(worker.ofType('error')[0].code, 'BAD_COINBASE');
    });

    // A coinbase creates new coins: its one input points at nothing. Work that
    // spends an existing output is an ordinary transaction dressed up as one,
    // and whatever its outputs say, a block built on it would be invalid.
    check('work that is not a coinbase transaction is refused, whoever it pays', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const socket = worker.login();
        const spending = job();
        const nullInput = '00'.repeat(32);
        assert.ok(spending.params[2].includes(nullInput), 'the harness coinbase starts from the null input');
        spending.params[2] = spending.params[2].replace(nullInput, '11'.repeat(32));
        socket.feed(spending);
        worker.drain();
        assert.strictEqual(hashes, 0);
        const [error] = worker.ofType('error');
        assert.strictEqual(error.code, 'BAD_COINBASE');
        assert.match(error.message, /not a coinbase transaction/);
        assert.deepStrictEqual(submits(socket), []);

        // Good work after it is mined as usual.
        socket.feed(job('good'));
        assert.ok(hashes > 0, 'the next valid job was not mined');
    });

    // One refused job is a warning: the pool's next job can be good again.
    // Refused work with nothing hashed in between is trouble that lasts, and a
    // tray app must not leave that unsaid: the main process shows it as an error.
    check('work that is refused again and again is trouble that lasts', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job('honest'));
        worker.drain();
        socket.feed(thief('thief1'));
        assert.deepStrictEqual(worker.ofType('error'), [THEFT], 'the first refusal is a warning');
        assert.strictEqual(worker.states().at(-1), 'authorized');
        socket.feed(thief('thief2'));
        assert.deepStrictEqual(worker.messages.at(-1), { ...THEFT, lasting: true }, 'the last word, after the report of the connection');
        const saidAt = worker.clock.micros;
        const setClock = (msLater) => { worker.clock.micros = saidAt + msLater * 1000; };

        // Work that is hashed ends it. A refusal after that is a warning again.
        socket.feed(job('honest-again'));
        assert.strictEqual(worker.states().at(-1), 'mining');
        socket.feed(thief('later1'));
        assert.deepStrictEqual(worker.ofType('error').slice(2), [THEFT], 'a new row of refusals is said again');
        // Trouble that lasts brings the window up, so it is said once in ten
        // minutes at most: an intruder must not be able to do that at will.
        socket.feed(thief('later2'));
        socket.feed(thief('later3'));
        assert.strictEqual(lasting(worker).length, 1);
        setClock(TEN_MINUTES - 1);
        socket.feed(thief('later4'));
        assert.strictEqual(lasting(worker).length, 1);
        setClock(TEN_MINUTES);
        socket.feed(thief('later5'));
        assert.strictEqual(lasting(worker).length, 2, 'it still lasts ten minutes later');
        assert.strictEqual(worker.ofType('error').length, 4);
        // A clock that was set back must not keep it unsaid for as long.
        setClock(-TEN_MINUTES);
        socket.feed(thief('later6'));
        assert.strictEqual(lasting(worker).length, 3);
    });

    check('work refused before the sign-in is trouble once the sign-in is done', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.subscribe();
        socket.feed(thief('early1'));
        socket.feed(thief('early2'));
        assert.deepStrictEqual(worker.ofType('error'), [THEFT], 'not signed in yet: nothing could be hashed anyway');
        socket.feed({ id: 2, result: true, error: null });
        assert.deepStrictEqual(worker.messages.slice(-2), [{ type: 'state', state: 'authorized' }, { ...THEFT, lasting: true }]);

        // A sign-in with work to do just mines.
        const fine = createWorker({ hash: never });
        const other = fine.subscribe();
        other.feed(thief('early'));
        other.feed(job('honest'));
        other.feed({ id: 2, result: true, error: null });
        assert.strictEqual(fine.states().at(-1), 'mining');
        assert.deepStrictEqual(lasting(fine), []);
    });

    check('a new connection does not end a row of refused work', () => {
        const worker = createWorker({ hash: never });
        const first = worker.login();
        first.feed(thief('a'));
        first.feed(thief('b'));
        assert.strictEqual(lasting(worker).length, 1);
        first.emit('close');
        worker.fire('reconnect');
        worker.advance(TEN_MINUTES);
        const second = worker.login();
        assert.strictEqual(worker.ofType('error').length, 2, 'nothing was refused on this connection yet');
        second.feed(thief('c'));
        assert.deepStrictEqual(worker.ofType('error').slice(2), [{ ...THEFT, lasting: true }], 'the third refusal in the row');
        second.feed(thief('d'));
        assert.strictEqual(worker.ofType('error').length, 3, 'said in full already: no warning after it');
    });

    check('every kind of refused work counts, and only work that is hashed ends the row', () => {
        // Malformed work, with no older work to go on with.
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        const malformed = (id) => {
            const notification = job(id, { clean: false });
            notification.params[1] = 'not hex';
            return notification;
        };
        socket.feed(malformed('m1'));
        socket.feed(malformed('m2'));
        assert.deepStrictEqual(worker.ofType('error').map((error) => [error.code, error.lasting]), [['BAD_JOB', undefined], ['BAD_JOB', true]]);
        // With older work that stays valid, mining goes on: that is no refusal to count.
        socket.feed(job('honest'));
        worker.drain();
        socket.feed(malformed('m3'));
        socket.feed(malformed('m4'));
        assert.strictEqual(worker.states().at(-1), 'mining');
        assert.strictEqual(lasting(worker).length, 1);

        // Work that passes every check on arrival and fails when its header is
        // built was never hashed: the row goes on.
        let broken = false;
        const helpers = require('../lib/hash-utils');
        const faulty = createWorker({
            hash: never,
            hashUtils: {
                computeMerkleRoot(...args) {
                    if (broken) throw new Error('merkle fault');
                    return helpers.computeMerkleRoot(...args);
                },
            },
        });
        const other = faulty.login();
        broken = true;
        other.feed(job('doomed1'));
        other.feed(job('doomed2'));
        assert.deepStrictEqual(faulty.ofType('error').map((error) => [error.code, error.lasting]), [['INTERNAL', undefined], ['INTERNAL', true]]);
        assert.strictEqual(faulty.states().at(-1), 'authorized');
        // A fault in the hashing itself, the moment the work begins: the
        // window said "Mining" for an instant, and must not be left saying so.
        let failing = true;
        const crashing = createWorker({ hash: () => { if (failing) throw new Error('hash fault'); return never(); } });
        const fourth = crashing.login();
        fourth.feed(job('h1'));
        assert.doesNotThrow(() => fourth.feed(job('h2')));
        assert.deepStrictEqual(crashing.messages.slice(-3).map((message) => [message.state || message.code, message.lasting]),
            [['mining', undefined], ['authorized', undefined], ['INTERNAL', true]], 'trouble that lasts is the last word');
        assert.strictEqual(crashing.named('resumeMining').length + crashing.immediates.length, 0, 'the loop has stopped');
        failing = false;
        fourth.feed(job('h3'));
        assert.strictEqual(crashing.states().at(-1), 'mining');
        // Different faults in one row: it is the row that lasts, and the latest fault names it.
        const mixed = createWorker({ hash: never });
        const third = mixed.login();
        third.feed(malformed('m'));
        third.feed(thief('t'));
        assert.deepStrictEqual(mixed.ofType('error').map((error) => [error.code, error.lasting]), [['BAD_JOB', undefined], ['PAYOUT_MISMATCH', true]]);
    });

    // A warning describes a problem that is going on. The pool sends new work
    // about twice a minute: the first good job after a problem ends the warning.
    check('a warning lasts until the next good job, not for the rest of the connection', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job('first'));
        const miningReports = () => worker.states().filter((state) => state === 'mining').length;
        assert.strictEqual(miningReports(), 1);
        socket.feed(job('second'));
        assert.strictEqual(miningReports(), 1, 'without a problem, new work is not news');

        socket.raw('this is not JSON\n');
        assert.deepStrictEqual(worker.ofType('error').map((error) => error.code), ['PROTOCOL']);
        assert.strictEqual(miningReports(), 1);
        socket.feed(job('third'));
        assert.strictEqual(miningReports(), 2, 'mining is confirmed again, which ends the warning');
        assert.strictEqual(worker.messages.at(-1).type, 'state');
        socket.feed(job('fourth'));
        assert.strictEqual(miningReports(), 2, 'and once is enough');

        // Malformed work that leaves the old work valid: mining goes on, with a warning.
        const kept = job('broken', { clean: false });
        kept.params[1] = 'not hex';
        socket.feed(kept);
        assert.deepStrictEqual(worker.ofType('error').map((error) => error.code), ['PROTOCOL', 'BAD_JOB']);
        assert.strictEqual(worker.states().at(-1), 'mining', 'the old work is still being mined');
        socket.feed(job('fifth'));
        assert.strictEqual(miningReports(), 3);
    });

    // Cannot happen with the real helpers: every field was checked when the job
    // arrived. If it happens all the same, the window must not go on showing
    // "Mining" and a speed while nothing is hashed.
    check('a header that cannot be built stops the work and says so', () => {
        let broken = false;
        const helpers = require('../lib/hash-utils');
        const worker = createWorker({
            hash: never,
            hashUtils: {
                computeMerkleRoot(...args) {
                    if (broken) throw new Error('merkle\nfault');
                    return helpers.computeMerkleRoot(...args);
                },
            },
        });
        const socket = worker.login();
        broken = true;
        socket.feed(job('doomed'));
        const [error] = worker.ofType('error');
        assert.strictEqual(error.code, 'INTERNAL');
        assert.strictEqual(error.message, 'Failed to build the block header: merkle fault');
        assert.strictEqual(worker.states().at(-1), 'authorized', 'signed in, with nothing to hash');
        worker.drain();
        assert.deepStrictEqual(submits(socket), []);
        assert.strictEqual(worker.port.closed, false, 'the thread stays alive');

        broken = false;
        socket.feed(job('fine'));
        assert.strictEqual(worker.states().at(-1), 'mining');
    });

    check('a pool message that cannot be handled is reported and the next one is handled', () => {
        let broken = false;
        const helpers = require('../lib/hash-utils');
        const worker = createWorker({
            hash: never,
            hashUtils: {
                nbitsToTarget(...args) {
                    if (broken) throw new Error('target fault');
                    return helpers.nbitsToTarget(...args);
                },
            },
        });
        const socket = worker.login();
        broken = true;
        assert.doesNotThrow(() => socket.feed(job('doomed')));
        const [error] = worker.ofType('error');
        assert.strictEqual(error.code, 'INTERNAL');
        assert.strictEqual(error.message, 'Could not handle a pool message: target fault');
        assert.ok(!worker.states().includes('mining'));

        broken = false;
        socket.feed(job('fine'));
        assert.strictEqual(worker.states().at(-1), 'mining');
    });

    // The same for a message that is not work. Said once for each connection:
    // the next message is likely to fail the same way.
    check('a fault in handling any other pool message is survived and said once', () => {
        let broken = false;
        const helpers = require('../lib/hash-utils');
        const worker = createWorker({
            hash: never,
            hashUtils: {
                difficultyToTarget(...args) {
                    if (broken) throw new Error('difficulty\nfault');
                    return helpers.difficultyToTarget(...args);
                },
            },
        });
        const socket = worker.login();
        socket.feed(job('first'));
        broken = true;
        for (const difficulty of [2, 4, 8]) {
            assert.doesNotThrow(() => socket.feed({ id: null, method: 'mining.set_difficulty', params: [difficulty] }));
        }
        assert.deepStrictEqual(worker.ofType('error'),
            [{ type: 'error', code: 'INTERNAL', message: 'Could not handle a pool message: difficulty fault' }]);
        assert.strictEqual(worker.states().at(-1), 'mining', 'the work in progress goes on');
        socket.emit('close');
        worker.fire('reconnect');
        worker.login().feed({ id: null, method: 'mining.set_difficulty', params: [16] });
        assert.strictEqual(worker.ofType('error').length, 2, 'a new connection may say it once more');
    });

    check('malformed work is refused without allocating and stops stale work', () => {
        let hashes = 0;
        const worker = createWorker({ hash: () => { hashes++; return never(); } });
        const socket = worker.login();
        socket.feed(job());
        assert.strictEqual(hashes, 2000, 'the first chunk of the good job ran');
        const hostile = job('big');
        hostile.params[1] = { length: 20000000 }; // Buffer.from() would allocate 20 MB for this
        const before = Date.now();
        socket.feed(hostile);
        assert.ok(Date.now() - before < 200, 'rejected by type, not after a huge allocation');
        worker.drain();
        assert.strictEqual(hashes, 2000, 'the old job is not mined after an unreadable replacement');
        assert.strictEqual(worker.ofType('error')[0].code, 'BAD_JOB');
        assert.strictEqual(worker.states().at(-1), 'authorized', 'signed in, waiting for usable work');
        // An unreadable job that says "keep the old work" leaves a running job alone.
        socket.feed(job('again'));
        const keep = job('short');
        keep.params[8] = false;
        keep.params[5] = 'zz';
        socket.feed(keep);
        worker.drain();
        assert.strictEqual(worker.states().at(-1), 'mining');
    });

    check('client.reconnect never follows the host the pool names', () => {
        const worker = createWorker();
        const socket = worker.login();
        socket.feed({ id: null, method: 'client.reconnect', params: ['evil.example', 4444, 5] });
        assert.ok(socket.destroyed);
        const state = worker.ofType('state').at(-1);
        assert.strictEqual(state.state, 'disconnected');
        assert.strictEqual(state.retryInMs, 5000);
        worker.fire('reconnect');
        assert.strictEqual(worker.sockets.at(-1).host, 'stratum.ckpool.org');
        assert.strictEqual(worker.sockets.at(-1).port, 3333);
    });

    check('pool messages are forwarded as single-line notices', () => {
        const worker = createWorker();
        const socket = worker.login();
        socket.feed({ id: null, method: 'client.show_message', params: ['Pool\nrestart\u0007 soon'] });
        assert.deepStrictEqual(worker.ofType('notice'), [{ type: 'notice', message: 'Pool restart soon' }]);
        socket.feed({ id: null, method: 'mining.unknown_extension', params: [] });
        assert.strictEqual(worker.ofType('error').length, 0, 'unknown pool calls are ignored');
    });

    // Only a stand-in pool has blocks this easy. The rule is the same: what
    // makes the block is sent, also when it is no share at the difficulty asked.
    check('a hash that makes an easy block is sent at a harder share difficulty', () => {
        const easyBlock = job('easy');
        easyBlock.params[6] = '1e00ffff'; // block difficulty 1/256
        // Difficulty 1/16: enough for this block, not for a share at difficulty 1.
        const worker = createWorker({ hash: () => hashOf(1n << 228n) });
        const socket = worker.login();
        socket.feed(easyBlock);
        assert.deepStrictEqual(worker.ofType('share_submitted').map((share) => share.blockCandidate), [true]);
        assert.strictEqual(submits(socket).length, 1);
    });

    check('a hash below the network target is flagged as a block candidate', () => {
        const worker = createWorker({ hash: () => Buffer.alloc(32) });
        const socket = worker.login();
        socket.feed(job());
        const submitted = worker.ofType('share_submitted')[0];
        assert.strictEqual(submitted.blockCandidate, true);
        socket.feed({ id: submitted.id, result: true, error: null });
        assert.strictEqual(worker.ofType('share_accepted')[0].blockCandidate, true);
    });

    check('a stop request closes the connection and lets the thread end', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job());
        worker.send({ type: 'stop' });
        assert.ok(socket.destroyed);
        assert.strictEqual(worker.messages.at(-1).type, 'stopped');
        assert.ok(worker.port.closed, 'the port is closed so nothing keeps the thread alive');
        assert.strictEqual(worker.named('watchdog').length + worker.named('reconnect').length, 0);
        worker.drain();
        assert.strictEqual(worker.named('resumeMining').length, 0, 'the mining loop does not resume');
    });

    check('a stop request during the pause between two sweeps leaves no timer behind', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job());
        worker.drain(); // one sweep is done: the loop now rests for the CPU limit
        assert.strictEqual(worker.named('resumeMining').length, 1);
        worker.send({ type: 'stop' });
        assert.deepStrictEqual(worker.timers.map((timer) => timer.name), [], 'nothing keeps the thread alive');
    });

    check('a lost connection during the pause takes the pause with it', () => {
        const worker = createWorker({ hash: never });
        const socket = worker.login();
        socket.feed(job());
        worker.drain();
        socket.emit('close');
        assert.deepStrictEqual(worker.timers.map((timer) => timer.name), ['reconnect']);
    });

    assert.strictEqual(failures.length, 0, failures.join('\n'));
};
