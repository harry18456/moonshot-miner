// Run the real worker with deterministic scheduling, a fake clock and an
// in-memory Stratum transport. No global require/timer patches and no
// connection to a real pool or a real wallet.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WORKER_PATH = path.join(__dirname, '../miner.worker.js');

// Public, well-known address (the genesis block's) and its scriptPubKey.
const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const WALLET_SCRIPT = '76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac';
const OTHER_SCRIPT = `0014${'11'.repeat(20)}`;
const EXTRANONCE1 = 'abcd1234';
const EXTRANONCE2_SIZE = 8;

function le64(value) {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value));
    return buffer.toString('hex');
}

function output(value, scriptHex) {
    return le64(value) + (scriptHex.length / 2).toString(16).padStart(2, '0') + scriptHex;
}

// Split a realistic coinbase transaction into the two halves a pool sends.
// The miner inserts extranonce1 + extranonce2 between them, inside the scriptSig.
function coinbaseParts(outputs) {
    const scriptPrefix = '03a0bb0d'; // block height push
    const scriptSuffix = `08${Buffer.from('moonshot').toString('hex')}`;
    const scriptLength = (scriptPrefix.length + scriptSuffix.length) / 2 + EXTRANONCE1.length / 2 + EXTRANONCE2_SIZE;
    return {
        coinb1: `0100000001${'00'.repeat(32)}ffffffff${scriptLength.toString(16).padStart(2, '0')}${scriptPrefix}`,
        coinb2: `${scriptSuffix}ffffffff${outputs.length.toString(16).padStart(2, '0')}${outputs.join('')}00000000`,
    };
}

// Same layout as live ckpool work: 98 % to the miner, 2 % pool fee, then the
// zero-value witness commitment.
const DEFAULT_OUTPUTS = [
    output(306796313, WALLET_SCRIPT),
    output(6261149, OTHER_SCRIPT),
    output(0, `6a24aa21a9ed${'22'.repeat(32)}`),
];

function job(id = 'job1', { outputs = DEFAULT_OUTPUTS, clean = true } = {}) {
    const { coinb1, coinb2 } = coinbaseParts(outputs);
    return {
        id: null,
        method: 'mining.notify',
        params: [id, '01234567'.repeat(8), coinb1, coinb2,
            ['12'.repeat(32), '34'.repeat(32)], '20000000', '1d00ffff', '5e9e7c00', clean],
    };
}

/**
 * @param {object} [options]
 * @param {number} [options.cpuLimit]      percent of one core (default 50)
 * @param {(header: Buffer) => Buffer} [options.hash]  replaces sha256d in the mining loop
 * @param {number} [options.microsPerHash] fake time one hash takes (default 10, so a
 *                                         10,000-hash sweep is 100 ms of "work")
 * @param {object} [options.workerData]    extra workerData fields
 * @param {object} [options.hashUtils]     replacements for functions of lib/hash-utils,
 *                                         to make one of them fail on purpose
 */
function createWorker({ cpuLimit = 50, hash, microsPerHash = 10, workerData = {}, hashUtils = {} } = {}) {
    const sockets = [], messages = [], timers = [], immediates = [], handlers = {};
    const clock = { micros: 1700000000000000 };
    const port = { closed: false };

    class Socket {
        constructor() { this.handlers = {}; this.writes = []; this.options = {}; sockets.push(this); }
        setEncoding(encoding) { this.options.encoding = encoding; }
        setKeepAlive(enable, delay) { this.options.keepAlive = { enable, delay }; }
        setNoDelay(enable) { this.options.noDelay = enable; }
        connect(port_, host, callback) { this.port = port_; this.host = host; this.connected = callback; }
        on(event, callback) { this.handlers[event] = callback; return this; }
        removeAllListeners() { this.handlers = {}; }
        destroy() { this.destroyed = true; }
        write(line) { this.writes.push(JSON.parse(line)); return true; }
        emit(event, ...args) { this.handlers[event]?.(...args); }
        feed(message) { this.emit('data', `${JSON.stringify(message)}\n`); }
        raw(text) { this.emit('data', text); }
    }

    const helpers = require('../lib/hash-utils');
    const countedHash = (header) => {
        clock.micros += microsPerHash;
        return (hash || helpers.sha256d)(header);
    };
    const context = {
        Buffer, console,
        Date: { now: () => Math.floor(clock.micros / 1000) },
        Math: Object.assign(Object.create(Math), { random: () => 0 }),
        require(id) {
            if (id === 'worker_threads') return {
                // easyWork: these tests hand out easy work, as a stand-in pool does.
                workerData: { walletAddress: WALLET, cpuLimit, appVersion: 'test', easyWork: true, ...workerData },
                parentPort: {
                    // Cloned like a real MessagePort does: catches unclonable payloads and
                    // gives the tests plain objects from their own realm.
                    postMessage: (message) => messages.push(structuredClone(message)),
                    on: (event, callback) => { handlers[event] = callback; },
                    close: () => { port.closed = true; },
                },
            };
            if (id === 'net') return { Socket };
            if (id === './lib/hash-utils') return { ...helpers, sha256d: countedHash, ...hashUtils };
            if (id.startsWith('./lib/')) return require(path.join(__dirname, '..', id));
            throw new Error(`Unexpected worker dependency: ${id}`);
        },
        setTimeout(callback, delay) {
            const timer = { callback, delay, name: callback.name };
            timers.push(timer);
            return timer;
        },
        clearTimeout(timer) {
            const index = timers.indexOf(timer);
            if (index >= 0) timers.splice(index, 1);
        },
        setImmediate(callback) { immediates.push(callback); },
    };
    vm.createContext(context);
    // The filename lets V8 coverage attribute the run to the real file.
    vm.runInContext(fs.readFileSync(WORKER_PATH, 'utf8'), context, { filename: WORKER_PATH });

    const api = {
        sockets, messages, timers, immediates, clock, port,
        // Seed the boundary without spending 2^32 hashes to reach it.
        setCursor: vm.runInContext('(nonce, en2) => { nextNonce = nonce; extraNonce2 = en2; }', context),
        ofType: (type) => messages.filter((message) => message.type === type),
        states: () => messages.filter((message) => message.type === 'state').map((message) => message.state),
        named: (name) => timers.filter((timer) => timer.name === name),
        advance(ms) { clock.micros += ms * 1000; },
        /** Deliver a message from the main process. */
        send(message) { handlers.message?.(message); },
        subscribe(socket = sockets.at(-1)) {
            socket.connected();
            socket.feed({ id: 1, result: [[], EXTRANONCE1, EXTRANONCE2_SIZE], error: null });
            return socket;
        },
        /** subscribe + authorize: the usual start of a session. */
        login(socket = sockets.at(-1)) {
            api.subscribe(socket);
            socket.feed({ id: 2, result: true, error: null });
            return socket;
        },
        drain() {
            let count = 0;
            while (immediates.length) {
                if (++count > 100) throw new Error('Mining loop did not yield to sleep');
                immediates.shift()();
            }
        },
        /** Fire the oldest timer with this callback name, after its delay has "passed". */
        fire(name) {
            const index = timers.findIndex((timer) => timer.name === name);
            if (index < 0) throw new Error(`No pending timer named ${name}`);
            const [timer] = timers.splice(index, 1);
            clock.micros += timer.delay * 1000;
            timer.callback();
            return timer;
        },
    };
    return api;
}

module.exports = createWorker;
module.exports.job = job;
module.exports.output = output;
module.exports.WALLET = WALLET;
module.exports.WALLET_SCRIPT = WALLET_SCRIPT;
module.exports.OTHER_SCRIPT = OTHER_SCRIPT;
module.exports.EXTRANONCE1 = EXTRANONCE1;
module.exports.EXTRANONCE2_SIZE = EXTRANONCE2_SIZE;
