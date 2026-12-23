// Pure helpers for the Stratum V1 wire format: classify, validate and decode
// what the pool sends. No sockets, no timers, no worker_threads, so every rule
// here is unit-tested directly.
//
// Everything that arrives from the pool is untrusted: Stratum V1 is plaintext,
// so a network attacker can inject any line. These helpers refuse anything that
// is not exactly the expected type and size before the worker allocates memory
// for it or hashes it.

const MAX_TEXT_LENGTH = 160;
const MAX_JOB_ID_LENGTH = 128;
// A coinbase half is a few hundred bytes in practice; 10 kB leaves generous
// room without letting one message allocate megabytes.
const MAX_COINBASE_PART_BYTES = 10000;
// A 4M-weight block cannot hold enough transactions for a deeper merkle tree.
const MAX_MERKLE_BRANCHES = 24;
const MAX_EXTRANONCE1_BYTES = 16;
const MAX_EXTRANONCE2_BYTES = 8;

const RECONNECT_BASE_MS = 5000;
const RECONNECT_MAX_MS = 60000;
const RECONNECT_JITTER = 0.2;
// Waits before signing in again after the pool refused the address, by the
// number of refusals in a row. The last one repeats.
const REFUSAL_WAITS_MS = Object.freeze([60000, 300000, 900000, 1800000]);

// The hardest share a pool may ask for. No share has to be harder than a
// block, and Bitcoin's own difficulty is about 1.5e14 (2026).
const MAX_DIFFICULTY = 1e20;

const HEX_RE = /^[0-9a-fA-F]*$/;
// Characters that are not seen and take no room, but can change what is seen:
// text direction, zero-width joins, invisible tags, fillers. Without them the
// text reads as it looks.
const NO_WIDTH_RE = /\p{Default_Ignorable_Code_Point}+/gu;
// Characters that are not seen and stand for a gap, or have no agreed look at
// all: controls, private-use and unassigned code points, lone surrogates, the
// two Unicode line breaks, and the blank Braille cell.
const UNSEEN_RE = /[\p{C}\p{Zl}\p{Zp}\u2800]+/gu;
const JOB_ID_RE = /^[\x21-\x7e]+$/;

/**
 * Make pool-supplied text safe to show and to log: single line, nothing in it
 * that is not seen (see UNSEEN_RE), bounded length.
 * @param {unknown} value
 * @param {number} [maxLength]
 * @returns {string} '' when the value is not a string
 */
function sanitizeText(value, maxLength = MAX_TEXT_LENGTH) {
    if (typeof value !== 'string') return '';
    const clean = value.replace(NO_WIDTH_RE, '').replace(UNSEEN_RE, ' ').replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLength) return clean;
    // Cut between characters: half of a surrogate pair is not text.
    return `${clean.slice(0, maxLength - 3).replace(/[\ud800-\udbff]$/, '')}...`;
}

/**
 * Turn the `error` member of a Stratum response into short text.
 * Pools disagree on the shape: `[23, "Above target", null]`, a bare string
 * such as `"Invalid bitcoin address"`, or `{ code, message }`.
 * @param {unknown} error
 * @param {string} [fallback] used when the pool gave no usable reason
 * @returns {string}
 */
function describePoolError(error, fallback = 'no reason given') {
    if (typeof error === 'string') return sanitizeText(error) || fallback;
    if (Array.isArray(error)) {
        const text = error.find((part) => typeof part === 'string' && part.trim());
        if (text) return sanitizeText(text);
        const code = error.find((part) => Number.isFinite(part));
        return code === undefined ? fallback : `code ${code}`;
    }
    if (error && typeof error === 'object') {
        if (typeof error.message === 'string' && error.message.trim()) return sanitizeText(error.message);
        return Number.isFinite(error.code) ? `code ${error.code}` : fallback;
    }
    return Number.isFinite(error) ? `code ${error}` : fallback;
}

/**
 * Numeric error code of a Stratum `error` member, for log files.
 * @param {unknown} error
 * @returns {number|null}
 */
function poolErrorCode(error) {
    if (Array.isArray(error)) {
        const code = error.find((part) => Number.isFinite(part));
        return code === undefined ? null : code;
    }
    if (error && typeof error === 'object' && Number.isFinite(error.code)) return error.code;
    return Number.isFinite(error) ? error : null;
}

/**
 * Sort an incoming JSON value into the three JSON-RPC roles.
 * A message with a `method` is something the pool asks or tells us; only a
 * message without one may be matched against the ids of our own requests.
 * (Matching on id alone would let a pool request that happens to use id 1 or 2
 * be mistaken for our subscribe/authorize answer.)
 * @param {unknown} message
 * @returns {'request'|'notification'|'response'|'invalid'}
 */
function classifyMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return 'invalid';
    if (typeof message.method === 'string' && message.method) {
        return message.id === null || message.id === undefined ? 'notification' : 'request';
    }
    if (message.method !== undefined && message.method !== null) return 'invalid';
    return ('result' in message || 'error' in message) ? 'response' : 'invalid';
}

/**
 * Decode a hex string after checking its type and size, so malformed input is
 * rejected instead of being silently truncated by Buffer.from().
 * @param {unknown} value
 * @param {{ name: string, bytes?: number, minBytes?: number, maxBytes?: number }} rule
 * @returns {Buffer}
 * @throws {Error} naming the field and what is wrong with it
 */
function decodeHex(value, { name, bytes, minBytes = 0, maxBytes = Infinity }) {
    if (typeof value !== 'string') throw new Error(`${name} is not a string`);
    if (value.length % 2 !== 0 || !HEX_RE.test(value)) throw new Error(`${name} is not valid hex`);
    const length = value.length / 2;
    if (bytes !== undefined && length !== bytes) throw new Error(`${name} must be ${bytes} bytes, got ${length}`);
    if (length < minBytes) throw new Error(`${name} is too short (${length} bytes)`);
    if (length > maxBytes) throw new Error(`${name} is too long (${length} bytes)`);
    return Buffer.from(value, 'hex');
}

/**
 * Validate the result of `mining.subscribe`:
 * `[ subscriptions, extranonce1 (hex), extranonce2_size ]`.
 * @param {unknown} result
 * @returns {{ extraNonce1: Buffer, extraNonce2Size: number }}
 * @throws {Error}
 */
function parseSubscribeResult(result) {
    if (!Array.isArray(result) || result.length < 3) throw new Error('subscribe result is not a 3-item list');
    const extraNonce1 = decodeHex(result[1], { name: 'extranonce1', minBytes: 1, maxBytes: MAX_EXTRANONCE1_BYTES });
    const extraNonce2Size = result[2];
    if (!Number.isInteger(extraNonce2Size) || extraNonce2Size < 1 || extraNonce2Size > MAX_EXTRANONCE2_BYTES) {
        throw new Error('extranonce2 size must be an integer from 1 to 8');
    }
    return { extraNonce1, extraNonce2Size };
}

function parseJobId(value) {
    if (Number.isSafeInteger(value)) return value;
    if (typeof value !== 'string' || !value || value.length > MAX_JOB_ID_LENGTH) throw new Error('job id is not a short string');
    // It is written to the log and sent back with every share. Pools use hex
    // or letters and digits; anything else has no business in either place.
    if (!JOB_ID_RE.test(value)) throw new Error('job id is not plain visible ASCII');
    return value;
}

/**
 * Validate and decode the params of `mining.notify`:
 * `[jobId, prevHash, coinb1, coinb2, merkleBranch[], version, nbits, ntime, cleanJobs]`.
 * @param {unknown} params
 * @returns {{ jobId: string|number, prevHash: Buffer, coinb1: Buffer, coinb2: Buffer,
 *   merkleBranch: Buffer[], version: Buffer, nbits: Buffer, ntime: Buffer, cleanJobs: boolean }}
 * @throws {Error} naming the first field that is wrong
 */
function parseNotifyParams(params) {
    if (!Array.isArray(params) || params.length < 9) throw new Error('mining.notify needs 9 params');
    const branches = params[4];
    if (!Array.isArray(branches)) throw new Error('merkle branch is not a list');
    if (branches.length > MAX_MERKLE_BRANCHES) throw new Error(`merkle branch has ${branches.length} entries`);
    return {
        jobId: parseJobId(params[0]),
        prevHash: decodeHex(params[1], { name: 'prevhash', bytes: 32 }),
        coinb1: decodeHex(params[2], { name: 'coinb1', minBytes: 1, maxBytes: MAX_COINBASE_PART_BYTES }),
        coinb2: decodeHex(params[3], { name: 'coinb2', minBytes: 1, maxBytes: MAX_COINBASE_PART_BYTES }),
        merkleBranch: branches.map((branch, index) => decodeHex(branch, { name: `merkle branch ${index}`, bytes: 32 })),
        version: decodeHex(params[5], { name: 'version', bytes: 4 }),
        nbits: decodeHex(params[6], { name: 'nbits', bytes: 4 }),
        ntime: decodeHex(params[7], { name: 'ntime', bytes: 4 }),
        cleanJobs: params[8] === true,
    };
}

/**
 * Read the difficulty out of `mining.set_difficulty` params.
 * @param {unknown} params
 * @returns {number|null} null when it is not a finite positive number
 */
function parseDifficulty(params) {
    if (!Array.isArray(params)) return null;
    const raw = params[0];
    const difficulty = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    if (typeof difficulty !== 'number' || !Number.isFinite(difficulty) || difficulty <= 0) return null;
    return Math.min(difficulty, MAX_DIFFICULTY);
}

/**
 * Delay before the next reconnect attempt: 5 s doubling to a 60 s ceiling,
 * plus up to 20 % jitter so many miners do not hammer a recovering pool in step.
 * @param {number} attempt consecutive failures so far (0 for the first retry)
 * @param {number} [random] value in [0, 1), injectable for tests
 * @returns {number} milliseconds
 */
function reconnectDelay(attempt, random = Math.random()) {
    const steps = Number.isFinite(attempt) && attempt > 0 ? Math.min(Math.floor(attempt), 10) : 0;
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** steps);
    const jitter = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0;
    return Math.round(base * (1 + RECONNECT_JITTER * jitter));
}

/**
 * A limit on the lines a pool may send: `burst` at once, then `perSecond`.
 * A real pool sends a line every few seconds. Without a limit, a party that
 * writes thousands of lines a second keeps the app busy with nothing else.
 * @param {{ burst: number, perSecond: number }} limit whole numbers
 * @returns {(nowMs: number) => boolean} call it for each line: false when the line is one too many
 */
function createLineBudget({ burst, perSecond }) {
    const LINE = 1000; // one line costs a thousand credits; a millisecond earns `perSecond`
    let credit = burst * LINE;
    let last = null;
    return function takeLine(nowMs) {
        // A clock that was set back earns nothing and costs nothing.
        if (last !== null && nowMs > last) credit = Math.min(burst * LINE, credit + (nowMs - last) * perSecond);
        last = nowMs;
        if (credit < LINE) return false;
        credit -= LINE;
        return true;
    };
}

/**
 * Wait before signing in again after the pool refused the address: 1, 5, 15,
 * then every 30 minutes, plus up to 20 % jitter. A refusal is not final:
 * ckpool checks an address by asking its own bitcoin node and reads no answer
 * as "invalid". The waits are longer than ckpool's own limit on failed
 * sign-ins, which grows to 10 minutes.
 * @param {number} refusals refusals in a row before this one (0 for the first)
 * @param {number} [random] value in [0, 1), injectable for tests
 * @returns {number} milliseconds
 */
function refusalWaitMs(refusals, random = Math.random()) {
    const last = REFUSAL_WAITS_MS.length - 1;
    const index = typeof refusals === 'number' && refusals > 0 ? Math.min(Math.floor(refusals), last) : 0;
    const jitter = Number.isFinite(random) ? Math.min(Math.max(random, 0), 1) : 0;
    return Math.round(REFUSAL_WAITS_MS[index] * (1 + RECONNECT_JITTER * jitter));
}

/**
 * Wait requested by `client.reconnect` params `[host, port, waitSeconds]`.
 * The host and port are deliberately ignored: following them would let anyone
 * who can inject one line move the miner to another pool.
 * @param {unknown} params
 * @returns {number} milliseconds, from 1 s to 60 s
 */
function reconnectWaitMs(params) {
    const seconds = Array.isArray(params) ? Number(params[2]) : NaN;
    if (!Number.isFinite(seconds)) return 1000;
    return Math.min(60, Math.max(1, Math.round(seconds))) * 1000;
}

module.exports = {
    MAX_TEXT_LENGTH,
    MAX_DIFFICULTY,
    sanitizeText,
    describePoolError,
    poolErrorCode,
    classifyMessage,
    decodeHex,
    parseSubscribeResult,
    parseNotifyParams,
    parseDifficulty,
    createLineBudget,
    reconnectDelay,
    reconnectWaitMs,
    refusalWaitMs,
};
