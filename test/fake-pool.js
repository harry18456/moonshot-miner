// A stand-in Stratum pool on 127.0.0.1 for the tests that run the real worker
// over real TCP (test/pool-integration.test.js and the end-to-end run).
// It checks every share itself, with code that shares nothing with the miner.
const crypto = require('crypto');
const net = require('net');
const { job, EXTRANONCE1, EXTRANONCE2_SIZE } = require('./worker-harness');

const DIFF1 = BigInt('0x00000000ffff0000000000000000000000000000000000000000000000000000');
// Difficulties here are small fractions; scaled to whole numbers to stay exact.
const DIFFICULTY_SCALE = 1000000000;
const DUPLICATE_SHARE = [22, 'Duplicate share', null];
const ABOVE_TARGET = [23, 'Above target', null];

const digest = (buffer) => crypto.createHash('sha256').update(buffer).digest();
const hash256 = (buffer) => digest(digest(buffer));

/** The largest hash value that is a share at this pool difficulty. */
function targetFor(difficulty) {
    return (DIFF1 * BigInt(DIFFICULTY_SCALE)) / BigInt(Math.round(difficulty * DIFFICULTY_SCALE));
}

/**
 * The pool's own check of a submitted share: rebuild the block header from
 * the work that was handed out and compare its hash with the target.
 * @param {object} notification   the mining.notify that was sent
 * @param {string[]} submitParams [worker, jobId, extraNonce2, ntime, nonce]
 * @param {{ extraNonce1: string, difficulty: number }} session
 * @returns {boolean}
 */
function shareIsValid(notification, [, , extraNonce2, ntime, nonce], { extraNonce1, difficulty }) {
    const p = notification.params;
    let root = hash256(Buffer.from(p[2] + extraNonce1 + extraNonce2 + p[3], 'hex'));
    for (const branch of p[4]) root = hash256(Buffer.concat([root, Buffer.from(branch, 'hex')]));
    const header = Buffer.alloc(80);
    header.writeUInt32LE(parseInt(p[5], 16), 0);
    Buffer.from(p[1], 'hex').swap32().copy(header, 4);
    root.copy(header, 36);
    header.writeUInt32LE(parseInt(ntime, 16), 68);
    header.writeUInt32LE(parseInt(p[6], 16), 72);
    header.writeUInt32LE(parseInt(nonce, 16), 76);
    const value = BigInt(`0x${Buffer.from(hash256(header)).reverse().toString('hex')}`);
    return value <= targetFor(difficulty);
}

// Every connection gets its own extranonce1, as a real pool gives.
function extraNonce1Of(session) {
    return ((parseInt(EXTRANONCE1, 16) + session - 1) >>> 0).toString(16).padStart(EXTRANONCE1.length, '0');
}

/**
 * @param {object} [options]
 * @param {object} [options.notification]   the work to hand out (mining.notify)
 * @param {number} [options.difficulty]     pool difficulty (1e-6: a share every few thousand hashes)
 * @param {number} [options.dropAfterAccepted]  after this many accepted shares the pool closes
 *                                              that connection, once (0: never)
 * @returns {Promise<{
 *   host: string, port: number, notification: object, difficulty: number,
 *   received: object[],   every message from a miner, in order, with its `session` number
 *   answers: object[],    { session, id, accepted, error } for every submitted share
 *   sessions: () => number,
 *   close: () => Promise<void>,
 * }>}
 */
function startFakePool({ notification = job('fake1'), difficulty = 0.000001, dropAfterAccepted = 0 } = {}) {
    const received = [];
    const answers = [];
    const sockets = new Set();
    let sessions = 0;
    let accepted = 0;
    let dropped = false;

    function judge(session, params, seen) {
        const key = Array.isArray(params) ? params.slice(1).join(':') : '';
        if (seen.has(key)) return DUPLICATE_SHARE;
        seen.add(key);
        return shareIsValid(notification, params, { extraNonce1: extraNonce1Of(session), difficulty }) ? null : ABOVE_TARGET;
    }

    const server = net.createServer((socket) => {
        const session = ++sessions;
        const seen = new Set();
        sockets.add(socket);
        socket.setEncoding('utf8');
        socket.on('error', () => {});
        socket.on('close', () => sockets.delete(socket));
        const send = (message) => {
            if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
        };

        function handle(message) {
            received.push({ session, ...message });
            if (message.method === 'mining.subscribe') {
                // Same order as live ckpool: answer, difficulty, then work before authorization.
                send({ result: [[['mining.notify', 'subscription']], extraNonce1Of(session), EXTRANONCE2_SIZE], id: message.id, error: null });
                send({ params: [difficulty], id: null, method: 'mining.set_difficulty' });
                send(notification);
            } else if (message.method === 'mining.authorize') {
                send({ result: true, error: null, id: message.id });
            } else if (message.method === 'mining.submit') {
                const error = judge(session, message.params, seen);
                answers.push({ session, id: message.id, accepted: error === null, error });
                send(error ? { result: null, error, id: message.id } : { result: true, error: null, id: message.id });
                if (error === null && ++accepted === dropAfterAccepted && !dropped) {
                    dropped = true;
                    socket.end(); // the answer still goes out; then the line is dead
                }
            }
        }

        let buffer = '';
        socket.on('data', (chunk) => {
            buffer += chunk;
            let index;
            while ((index = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, index);
                buffer = buffer.slice(index + 1);
                if (line.trim()) handle(JSON.parse(line));
            }
        });
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve({
            host: '127.0.0.1',
            port: server.address().port,
            notification,
            difficulty,
            received,
            answers,
            sessions: () => sessions,
            close: () => new Promise((done) => {
                for (const socket of sockets) socket.destroy();
                server.close(() => done());
            }),
        }));
    });
}

module.exports = { startFakePool, shareIsValid, targetFor, extraNonce1Of };
