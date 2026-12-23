// Worker thread: Stratum V1 client plus the SHA256d mining loop.
//
// It reports to the main process only through structured messages
// ({ type, ... }; applyWorkerMessage in lib/miner-controller.js is the list of
// them), never through text that has to be pattern-matched. Pure parsing,
// hashing and address logic lives in ./lib and is unit-tested there; this
// file owns the socket, the timers and the nonce loop.

const { parentPort, workerData } = require('worker_threads');
const net = require('net');
const {
    sha256d, hashToBigInt, reverseBuffer, encodeExtraNonce2, buildBlockHeader, computeMerkleRoot,
    DIFF1_TARGET, difficultyToTarget, targetToDifficulty, nbitsToTarget,
} = require('./lib/hash-utils');
const {
    sanitizeText, describePoolError, poolErrorCode, classifyMessage, parseSubscribeResult, parseNotifyParams,
    parseDifficulty, createLineBudget, reconnectDelay, reconnectWaitMs, refusalWaitMs,
} = require('./lib/stratum-protocol');
const { payoutShare } = require('./lib/coinbase');
const { addressToScript, isPayoutAddress } = require('./lib/btc-address');
const { clampCpuLimit } = require('./lib/config-validation');

// --- Configuration (from the main process) ---
const settings = workerData || {};
const walletAddress = settings.walletAddress;
const cpuLimit = clampCpuLimit(settings.cpuLimit);
const POOL_HOST = (settings.pool && settings.pool.host) || 'stratum.ckpool.org';
const POOL_PORT = (settings.pool && settings.pool.port) || 3333;
const USER_AGENT = `MoonshotMiner/${sanitizeText(String(settings.appVersion || 'dev'), 20)}`;
// scriptPubKey of the user's address: every job must pay it (see payoutProblem).
// Null for anything that is not an address a person can own.
const payoutScript = isPayoutAddress(walletAddress) ? addressToScript(walletAddress) : null;

// Our own request ids. Share submissions count up from FIRST_SHARE_ID.
const ID_SUBSCRIBE = 1;
const ID_AUTHORIZE = 2;
const ID_SUGGEST_DIFFICULTY = 3;
const FIRST_SHARE_ID = 100;

const HANDSHAKE_TIMEOUT_MS = 30000;
// ckpool sends new work at least every 30 s, so 90 s of silence means the
// connection is dead even if the OS has not noticed (half-open TCP).
const SILENCE_TIMEOUT_MS = 90000;
const WATCHDOG_INTERVAL_MS = 15000;
const SHARE_TIMEOUT_MS = 60000;
const KEEPALIVE_MS = 30000;
const MAX_LINE_LENGTH = 1000000;
const SWEEP_HASHES = 10000;
const CHUNK_HASHES = 2000;
const HASHRATE_WINDOW_MS = 1000;
const MAX_SLEEP_MS = 60000;
// A solo pool keeps a small fee (ckpool: 2 %). Anything that pays the user
// less than this share of the block is not the work that was asked for.
const MIN_PAYOUT_RATIO = 0.9;
// Stratum V1 is plaintext: anyone on the network path can write lines into
// the connection. The limits below are what a real pool never comes near.
// Only a stand-in pool (tests, development) is let off them: it hands out
// work that is easy on purpose, and answers many shares a second.
const EASY_WORK = settings.easyWork === true;
// The easiest share. Without this floor one injected mining.set_difficulty
// turns every hash into a share and floods the pool, the log and the disk.
const MIN_DIFFICULTY = EASY_WORK ? 0 : 1;
// The easiest block. The network's difficulty has been above this since 2017
// and can fall by a factor of four at most in two weeks. Without this floor an
// injected job with an easy nBits makes every share a "possible block".
const MAX_NETWORK_TARGET = EASY_WORK ? null : DIFF1_TARGET / 10n ** 12n;
// Lines the pool may send: this many at once, then one a second. ckpool sends
// new work every 5 to 30 seconds.
const LINE_LIMIT = Object.freeze({ burst: 30, perSecond: 1 });
// A pool that goes over it is left alone for this long.
const FLOOD_WAIT_MS = 60000;
// One refused job is a warning: the pool's next job can be good again. This
// many in a row, with nothing hashed in between, is trouble that lasts. The
// main process then shows an error, and the window comes up.
const STALLED_AFTER_JOBS = 2;
// Said at most this often, so that nobody on the network path can bring the
// window up at will.
const STALL_REPORT_GAP_MS = 10 * 60 * 1000;

// --- Session state ---
let socket = null;
let stopped = false; // set by a fatal error or a stop request: never reconnect
let currentJob = null;
let extraNonce1 = null; // Buffer
let extraNonce2Size = null;
let extraNonce2 = 0n;
let nextNonce = 0;
let isMining = false;
let miningGeneration = 0;
let isAuthorized = false;
let nextTarget = DIFF1_TARGET;
let nextDifficulty = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let refusals = 0; // sign-ins the pool refused, in a row
let takeLine = () => true; // the line limit of this connection
let lastNotice = ''; // the pool message last passed on
let internalErrorReported = false;
let watchdogTimer = null;
let resumeTimer = null; // the rest between two sweeps
let lastDataAt = 0;
let handshakeDeadline = 0;
let nextShareId = FIRST_SHARE_ID;
let protocolErrorReported = false;
let reportedJobErrors = new Set();
let refusedJobs = 0; // work refused in a row; only work that is hashed ends the row
let lastRefusal = null; // the latest of them on this connection
let stallReportedAt = null;
// True while the main process shows a warning from this worker (an `error`
// message). The next report that mining is going well ends it there.
let warningShown = false;
const pendingShares = new Map();

// Hashrate is averaged over about a second so the UI is not flooded.
let windowHashes = 0;
let windowMs = 0;
let hashrateReported = false;

// --- Messages to the main process ---

function post(message) {
    parentPort.postMessage(message);
}

function reportState(state, details) {
    post({ type: 'state', state, ...details });
}

function reportError(code, message, details) {
    warningShown = true;
    post({ type: 'error', code, message, ...details });
}

function reportProtocolError(message) {
    // Once per connection: a confused or hostile pool must not flood the log.
    if (protocolErrorReported) return;
    protocolErrorReported = true;
    reportError('PROTOCOL', message);
}

// --- Connection lifecycle ---

function cancelTimer(timer) {
    if (timer) clearTimeout(timer);
    return null;
}

function stopMiningLoop() {
    isMining = false;
    // Queued callbacks from an ended session must never resume when a new
    // connection flips isMining back to true.
    miningGeneration++;
    // At a low CPU limit the loop rests most of the time. A rest that is left
    // waiting would keep the thread alive long after a stop request.
    resumeTimer = cancelTimer(resumeTimer);
    windowHashes = 0;
    windowMs = 0;
    hashrateReported = false;
}

function dropSocket() {
    if (!socket) return;
    const old = socket;
    socket = null;
    old.removeAllListeners();
    // A destroyed socket can still emit 'error'; unhandled, it would kill the worker.
    old.on('error', () => {});
    old.destroy();
}

function failPendingShares(reason) {
    for (const [id, share] of pendingShares) {
        post({ type: 'share_unknown', id, reason, blockCandidate: share.blockCandidate });
    }
    pendingShares.clear();
}

// Forget everything that belonged to the connection. The next subscribe
// replaces extraNonce1, so a leftover job would be mined on the wrong coinbase.
function endSession() {
    watchdogTimer = cancelTimer(watchdogTimer);
    stopMiningLoop();
    failPendingShares('disconnected');
    dropSocket();
    isAuthorized = false;
    currentJob = null;
    extraNonce1 = null;
    extraNonce2Size = null;
    extraNonce2 = 0n;
    nextNonce = 0;
    nextTarget = DIFF1_TARGET;
    nextDifficulty = null;
    protocolErrorReported = false;
    internalErrorReported = false;
    lastNotice = '';
    reportedJobErrors = new Set();
    lastRefusal = null;
}

function reconnectLater(reason, delayMs, details) {
    endSession();
    if (stopped || reconnectTimer) return;
    const delay = delayMs === undefined ? reconnectDelay(reconnectAttempt, Math.random()) : delayMs;
    reconnectAttempt++;
    reportState('disconnected', { reason, retryInMs: delay, ...details });
    reconnectTimer = setTimeout(function reconnect() {
        reconnectTimer = null;
        connect();
    }, delay);
}

// A problem that retrying cannot fix (there is no address that can be paid).
function fail(code, message) {
    stopped = true;
    reconnectTimer = cancelTimer(reconnectTimer);
    endSession();
    post({ type: 'fatal', code, message });
}

function shutdown() {
    stopped = true;
    reconnectTimer = cancelTimer(reconnectTimer);
    endSession();
    post({ type: 'stopped' });
    // Nothing else keeps the event loop alive, so the thread now exits by itself.
    parentPort.close();
}

function watchdog() {
    watchdogTimer = null;
    if (!socket || stopped) return;
    const time = Date.now();
    for (const [id, share] of [...pendingShares]) {
        if (time - share.submittedAt >= SHARE_TIMEOUT_MS) {
            pendingShares.delete(id);
            post({ type: 'share_unknown', id, reason: 'timeout', blockCandidate: share.blockCandidate });
        }
    }
    if (!isAuthorized && time >= handshakeDeadline) {
        reportError('HANDSHAKE_TIMEOUT', 'The pool did not complete the sign-in in time');
        reconnectLater('handshake timeout');
        return;
    }
    if (time - lastDataAt >= SILENCE_TIMEOUT_MS) {
        reportError('POOL_SILENT', 'The pool sent nothing for 90 seconds');
        reconnectLater('pool silent');
        return;
    }
    watchdogTimer = setTimeout(watchdog, WATCHDOG_INTERVAL_MS);
}

// Turns what one socket receives into lines for handleLine().
function lineReader(sock) {
    let buffer = '';
    return function onData(chunk) {
        if (socket !== sock) return;
        lastDataAt = Date.now();
        buffer += chunk;
        if (buffer.length > MAX_LINE_LENGTH) {
            // No newline in a megabyte: the stream is not Stratum any more.
            reportError('OVERSIZED_MESSAGE', 'The pool sent an oversized message');
            reconnectLater('oversized message');
            return;
        }
        let index;
        // handleLine() can end the session; stop reading the dead stream then.
        while (socket === sock && (index = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line) continue;
            if (!takeLine(lastDataAt)) {
                reportError('POOL_FLOOD', 'The pool sent more lines than a pool has reason to');
                reconnectLater('too many lines', FLOOD_WAIT_MS);
                return;
            }
            handleLine(line);
        }
    };
}

function connect() {
    if (stopped) return;
    endSession(); // never leave an older socket behind
    reportState('connecting', { host: POOL_HOST, port: POOL_PORT });

    const sock = new net.Socket();
    socket = sock;
    sock.setEncoding('utf8');
    // TCP keepalive lets the OS detect a dead peer; the watchdog covers the
    // cases keepalive misses (for example a NAT that still answers probes).
    sock.setKeepAlive(true, KEEPALIVE_MS);
    sock.setNoDelay(true);
    lastDataAt = Date.now();
    handshakeDeadline = lastDataAt + HANDSHAKE_TIMEOUT_MS;
    watchdogTimer = setTimeout(watchdog, WATCHDOG_INTERVAL_MS);
    takeLine = EASY_WORK ? () => true : createLineBudget(LINE_LIMIT);

    sock.on('data', lineReader(sock));
    sock.on('error', (err) => {
        if (socket !== sock) return;
        reportError('SOCKET', sanitizeText(err && err.message) || 'Network error', { errno: err && err.code });
        reconnectLater('network error');
    });
    sock.on('close', () => {
        if (socket !== sock) return;
        reconnectLater('connection closed');
    });
    sock.connect(POOL_PORT, POOL_HOST, () => {
        if (socket !== sock) return;
        lastDataAt = Date.now();
        reportState('connected');
        sendJson({ id: ID_SUBSCRIBE, method: 'mining.subscribe', params: [USER_AGENT] });
    });
}

function sendJson(data) {
    if (!socket || socket.destroyed) return false;
    socket.write(`${JSON.stringify(data)}\n`);
    return true;
}

// --- Incoming messages ---

function handleLine(line) {
    let message;
    try {
        message = JSON.parse(line);
    } catch (_) {
        reportProtocolError('The pool sent a line that is not JSON');
        return;
    }
    const kind = classifyMessage(message);
    if (kind === 'invalid') {
        reportProtocolError('The pool sent a message this miner does not understand');
        return;
    }
    try {
        if (kind === 'response') handleResponse(message);
        else handlePoolCall(message, kind === 'request');
    } catch (err) {
        // One bad message must not take the worker thread down. Said once for
        // each connection: the next message is likely to fail the same way.
        if (internalErrorReported) return;
        internalErrorReported = true;
        reportError('INTERNAL', `Could not handle a pool message: ${sanitizeText(err && err.message)}`);
    }
}

function handleResponse(message) {
    if (message.id === ID_SUBSCRIBE) {
        onSubscribeResult(message);
    } else if (message.id === ID_AUTHORIZE) {
        onAuthorizeResult(message);
    } else if (pendingShares.has(message.id)) {
        onShareResult(message.id, message);
    }
    // ID_SUGGEST_DIFFICULTY and unknown ids need no action: the pool answers a
    // difficulty request with mining.set_difficulty, not with a result.
}

function handlePoolCall(message, expectsReply) {
    switch (message.method) {
    case 'mining.notify':
        try {
            onNotify(message.params);
        } catch (err) {
            // A fault of this program, not of the pool. The work is lost all the same.
            refuseJob({ code: 'INTERNAL', message: `Could not handle a pool message: ${sanitizeText(err && err.message)}` });
        }
        break;
    case 'mining.set_difficulty':
        onSetDifficulty(message.params);
        break;
    case 'client.reconnect':
        // Reconnect to the configured pool only; see reconnectWaitMs().
        reconnectLater('pool asked to reconnect', reconnectWaitMs(message.params));
        break;
    case 'client.show_message': {
        const text = sanitizeText(Array.isArray(message.params) ? message.params[0] : '');
        if (!text || text === lastNotice) break; // said already
        lastNotice = text;
        post({ type: 'notice', message: text });
        break;
    }
    case 'client.get_version':
        if (expectsReply) sendJson({ id: message.id, result: USER_AGENT, error: null });
        break;
    default:
        break; // other pool calls are optional extensions
    }
}

function onSubscribeResult(message) {
    if (extraNonce1) return; // a repeated answer must not reset a live session
    let subscription;
    try {
        if (message.error) throw new Error(describePoolError(message.error));
        subscription = parseSubscribeResult(message.result);
    } catch (err) {
        reportError('SUBSCRIBE_FAILED', `The pool refused the connection: ${sanitizeText(err.message)}`);
        reconnectLater('subscribe failed');
        return;
    }
    extraNonce1 = subscription.extraNonce1;
    extraNonce2Size = subscription.extraNonce2Size;
    sendJson({ id: ID_AUTHORIZE, method: 'mining.authorize', params: [walletAddress, 'x'] });
}

function onAuthorizeResult(message) {
    if (isAuthorized || !extraNonce1) return;
    if (message.result !== true) {
        // Not final. The address is a real one (it was checked before the
        // first connection), and ckpool refuses a real address whenever its
        // own bitcoin node gives no answer: see refusalWaitMs().
        reportError('AUTH_FAILED', describePoolError(message.error, 'the pool did not accept the wallet address'));
        const wait = refusalWaitMs(refusals, Math.random());
        refusals++;
        reconnectLater('sign-in refused', wait, { refusals });
        return;
    }
    refusals = 0;
    isAuthorized = true;
    // Ask for a difficulty a CPU can reach. The pool's mining.set_difficulty
    // stays authoritative.
    sendJson({ id: ID_SUGGEST_DIFFICULTY, method: 'mining.suggest_difficulty', params: [1] });
    reportState('authorized');
    // Work usually arrives before the authorization answer; start on it now.
    if (currentJob) beginMining();
    else reportStall();
}

function onSetDifficulty(params) {
    const asked = parseDifficulty(params);
    if (asked === null) return;
    const difficulty = Math.max(asked, MIN_DIFFICULTY);
    // Stratum difficulty changes take effect on the NEXT mining.notify.
    // An in-flight job keeps the target it was issued with.
    nextTarget = difficultyToTarget(difficulty);
    if (difficulty !== nextDifficulty) {
        nextDifficulty = difficulty;
        post({ type: 'difficulty', difficulty });
    }
}

function onShareResult(id, message) {
    const share = pendingShares.get(id);
    pendingShares.delete(id);
    const result = { id, blockCandidate: share.blockCandidate, elapsedMs: Date.now() - share.submittedAt };
    if (message.result === true) {
        post({ type: 'share_accepted', ...result });
        return;
    }
    post({
        type: 'share_rejected',
        ...result,
        // Some pools give the reason in a separate member instead of `error`.
        reason: describePoolError(message.error, sanitizeText(message['reject-reason']) || 'unknown reason'),
        code: poolErrorCode(message.error),
    });
}

// --- Work ---

function reportJobError(code, message, details) {
    // The same fault repeats with every job (about twice a minute): say it once.
    if (reportedJobErrors.has(code)) return;
    reportedJobErrors.add(code);
    reportError(code, message, details);
}

function dropJob() {
    currentJob = null;
    if (!isMining) return;
    stopMiningLoop();
    // Still signed in, but with nothing that may be hashed.
    if (isAuthorized) reportState('authorized');
}

// The coinbase transaction for one extranonce2 value, exactly as it is hashed.
// extraNonce2 is padded to extraNonce2Size bytes; the shared encoder keeps
// this byte-for-byte identical to what mining.submit sends.
function buildCoinbase(job, en2) {
    return Buffer.concat([job.coinb1, extraNonce1, encodeExtraNonce2(en2, extraNonce2Size), job.coinb2]);
}

// What is wrong with a coinbase, if anything. It must be a coinbase
// transaction that pays (nearly all of) the block to the user's own address.
// Stratum V1 is plaintext: without this check anyone on the network path could
// hand out work that pays somebody else.
function payoutProblem(coinbase) {
    let payout;
    try {
        payout = payoutShare(coinbase, payoutScript);
    } catch (err) {
        return { code: 'BAD_COINBASE', message: `The pool sent work that cannot be checked: ${sanitizeText(err.message)}` };
    }
    if (!payout.isCoinbase) {
        return { code: 'BAD_COINBASE', message: 'The pool sent work that cannot be checked: it is not a coinbase transaction' };
    }
    if (payout.ratio < MIN_PAYOUT_RATIO) {
        return {
            code: 'PAYOUT_MISMATCH',
            message: 'The pool sent work that does not pay your wallet address',
            details: { percent: Math.round(payout.ratio * 1000) / 10 },
        };
    }
    return null;
}

// Signed in, and the work was refused again and again: nothing is hashed, and
// nothing will be until the pool sends other work. True when that was said now.
function reportStall() {
    if (!isAuthorized || lastRefusal === null || refusedJobs < STALLED_AFTER_JOBS) return false;
    const time = Date.now();
    // A clock that was set back must not keep it unsaid for as long.
    if (stallReportedAt !== null && Math.abs(time - stallReportedAt) < STALL_REPORT_GAP_MS) return false;
    stallReportedAt = time;
    reportedJobErrors.add(lastRefusal.code);
    reportError(lastRefusal.code, lastRefusal.message, { ...lastRefusal.details, lasting: true });
    return true;
}

function refuseJob(problem) {
    refusedJobs++;
    lastRefusal = problem;
    // First, so that its report of the connection is not the last word.
    dropJob();
    if (!reportStall()) reportJobError(problem.code, problem.message, problem.details);
}

// Work is being hashed: a row of refused work is over, and the next refusal
// is news again.
function endRefusals() {
    if (refusedJobs === 0) return;
    refusedJobs = 0;
    reportedJobErrors = new Set();
}

function onNotify(params) {
    let job;
    try {
        job = parseNotifyParams(params);
    } catch (err) {
        const problem = { code: 'BAD_JOB', message: `The pool sent work that is malformed: ${sanitizeText(err.message)}` };
        // Work in progress goes on if the pool said that it stays valid.
        // Otherwise there is nothing left that may be hashed.
        if (currentJob && Array.isArray(params) && params[8] === false) reportJobError(problem.code, problem.message);
        else refuseJob(problem);
        return;
    }
    if (!extraNonce1) return; // work before the subscription answer cannot be checked
    const networkTarget = nbitsToTarget(job.nbits);
    if (MAX_NETWORK_TARGET !== null && networkTarget > MAX_NETWORK_TARGET) {
        refuseJob({ code: 'BAD_JOB', message: 'The pool sent work that is malformed: its block difficulty is far below Bitcoin\'s' });
        return;
    }

    // Refuse bad work before it replaces the current job. This looks at the
    // coinbase the first sweep will use; mine() checks every later one too.
    const problem = payoutProblem(buildCoinbase(job, job.cleanJobs ? 0n : extraNonce2));
    if (problem) {
        refuseJob(problem);
        return;
    }

    if (job.cleanJobs) {
        extraNonce2 = 0n;
        nextNonce = 0;
    }
    // A hash that makes a block is always sent, whatever difficulty the pool
    // (or somebody who writes in its name) asked for.
    const target = nextTarget > networkTarget ? nextTarget : networkTarget;
    currentJob = Object.freeze({
        ...job,
        ntimeHex: job.ntime.toString('hex'),
        target,
        // Top 32 bits of the target, for the cheap first comparison in mine().
        targetHigh: Number(target >> 224n),
        difficulty: nextDifficulty === null ? 1 : nextDifficulty,
        networkTarget,
    });

    // Only mine once the pool has authorized us; otherwise every share would be
    // rejected as "unauthorized".
    if (isAuthorized) beginMining();
}

function reportMining() {
    warningShown = false;
    reportState('mining', { difficulty: currentJob.difficulty });
}

function beginMining() {
    if (isMining) {
        // The running loop notices the new job by itself. Good work after a
        // problem is worth a report all the same: it ends the warning on screen.
        if (warningShown) reportMining();
        return;
    }
    reconnectAttempt = 0; // a working session resets the reconnect backoff
    reportMining();
    isMining = true;
    mine(++miningGeneration);
}

function buildHeader(job, coinbase) {
    return buildBlockHeader({
        version: job.version,
        prevHash: job.prevHash,
        merkleRoot: computeMerkleRoot(coinbase, job.merkleBranch),
        ntime: job.ntime,
        nbits: job.nbits,
        nonce: 0,
    });
}

// Pause that keeps the loop at `cpuLimit` percent of one core: after hashing
// for busyMs, rest for the matching share of time.
function sleepAfter(busyMs) {
    if (cpuLimit >= 100) return 0;
    return Math.min(MAX_SLEEP_MS, Math.round(Math.max(1, busyMs) * (100 - cpuLimit) / cpuLimit));
}

function accountHashes(hashes, cycleMs) {
    windowHashes += hashes;
    windowMs += cycleMs;
    // The first figure after a (re)start is sent at once so the UI does not
    // sit at zero; after that, about once per second.
    if (hashrateReported && windowMs < HASHRATE_WINDOW_MS) return;
    post({ type: 'hashrate', hashrate: Math.round(windowHashes * 1000 / Math.max(1, windowMs)) });
    hashrateReported = true;
    windowHashes = 0;
    windowMs = 0;
}

// The 80-byte header for one extranonce2 value. Null when this work must not be
// hashed: the reason is then reported and the job dropped.
function headerFor(job, en2) {
    try {
        const coinbase = buildCoinbase(job, en2);
        // Checked again for the exact bytes about to be hashed. The pool decides
        // where the extranonce sits in the transaction, so a job could pay the
        // user for one extranonce2 value and somebody else for the next.
        const problem = payoutProblem(coinbase);
        if (problem) {
            refuseJob(problem);
            return null;
        }
        return buildHeader(job, coinbase);
    } catch (err) {
        // Says "signed in, nothing to hash" instead of leaving "Mining" and a
        // speed on screen. A fresh job or a reconnect restarts the loop.
        refuseJob({ code: 'INTERNAL', message: `Failed to build the block header: ${sanitizeText(err && err.message)}` });
        return null;
    }
}

// The end of a sweep: remember where the next one continues, count the work,
// and rest as long as the CPU limit asks.
function finishSweep(generation, nonce, hashCount, startedAt) {
    // Continue from the next untested nonce. Random restarts can repeat work.
    nextNonce = nonce;
    const busyMs = Math.max(0, Date.now() - startedAt);
    const sleepMs = sleepAfter(busyMs);
    accountHashes(hashCount, busyMs + sleepMs);
    resumeTimer = setTimeout(function resumeMining() {
        resumeTimer = null;
        mine(generation);
    }, sleepMs);
}

/**
 * One sweep: up to SWEEP_HASHES nonces over one header, in small chunks. It
 * yields to the event loop (setImmediate) between chunks so incoming jobs,
 * set_difficulty and share responses are processed promptly.
 * `job`, `en2` and `header` are a snapshot, so a job or difficulty update that
 * arrives during a yield cannot desync the hashed header from what is submitted.
 */
function sweep(generation, job, en2, header) {
    const targetHigh = job.targetHigh;
    const startedAt = Date.now();
    let hashCount = 0;
    let nonce = nextNonce;

    function runChunk() {
        if (!isMining || generation !== miningGeneration) return;
        // If the job changed during a yield, abandon this stale sweep and rebuild.
        if (currentJob !== job) {
            accountHashes(hashCount, Math.max(0, Date.now() - startedAt));
            setImmediate(() => mine(generation));
            return;
        }
        const stop = Math.min(hashCount + CHUNK_HASHES, SWEEP_HASHES);
        while (hashCount < stop) {
            header.writeUInt32LE(nonce, 76);
            const hash = sha256d(header);
            // A hash is a little-endian 256-bit number. Its top 32 bits decide
            // almost every comparison, so the BigInt work is done only for the
            // rare hash that ties with the target there.
            const high = hash.readUInt32LE(28);
            const found = high < targetHigh || (high === targetHigh && hashToBigInt(hash) <= job.target);
            if (found) submitShare(job, en2, nonce, hash);
            hashCount++;
            nonce = (nonce + 1) >>> 0;
            if (nonce === 0) {
                // Exhaust the nonce space before advancing the coinbase; BigInt
                // preserves the full extraNonce2 width (up to eight bytes).
                extraNonce2 = (extraNonce2 + 1n) % (1n << BigInt(extraNonce2Size * 8));
            }
            if (found || nonce === 0) {
                finishSweep(generation, nonce, hashCount, startedAt);
                return;
            }
        }
        if (hashCount < SWEEP_HASHES) {
            setImmediate(runChunk); // yield so socket data is processed between chunks
        } else {
            finishSweep(generation, nonce, hashCount, startedAt);
        }
    }

    runChunk();
}

/**
 * Main mining function. One call is one sweep: it builds the header for the
 * current job and extranonce2, sweeps nonces over it, rests for the CPU limit
 * and then runs again.
 */
function mine(generation) {
    if (!isMining || generation !== miningGeneration) return;
    // There is one while the loop runs: dropJob() and endSession() stop it.
    const job = currentJob;
    // The extranonce2 is read once: the header and a share found in it must agree.
    const en2 = extraNonce2;
    const header = headerFor(job, en2);
    if (!header) return;
    sweep(generation, job, en2, header);
    endRefusals();
}

function submitShare(job, en2, nonce, hash) {
    const id = nextShareId++;
    const hashValue = hashToBigInt(hash);
    // A hash that also meets the network target is a whole block, not just a share.
    const blockCandidate = hashValue <= job.networkTarget;
    pendingShares.set(id, { submittedAt: Date.now(), blockCandidate });

    // extraNonce2: the same big-endian bytes used to build the coinbase.
    const extraNonce2Hex = encodeExtraNonce2(en2, extraNonce2Size).toString('hex');
    // nonce: big-endian hex, matching cgminer's sprintf("%08x", nonce).
    const nonceHex = (nonce >>> 0).toString(16).padStart(8, '0');
    sendJson({
        id,
        method: 'mining.submit',
        // ntime: as received with the job.
        params: [walletAddress, job.jobId, extraNonce2Hex, job.ntimeHex, nonceHex],
    });
    // Everything needed to identify this exact proof of work goes to the log
    // file, so a share (or a block) can still be traced if the answer is lost.
    post({
        type: 'share_submitted',
        id,
        jobId: String(job.jobId),
        blockCandidate,
        shareDifficulty: targetToDifficulty(hashValue),
        hash: reverseBuffer(hash).toString('hex'),
        extraNonce2: extraNonce2Hex,
        ntime: job.ntimeHex,
        nonce: nonceHex,
    });
}

// --- Start ---

parentPort.on('message', (message) => {
    if (message && message.type === 'stop') shutdown();
});

if (payoutScript) {
    connect();
} else {
    // The main process validates the address first; this is the last line of defence.
    fail('INVALID_WALLET', 'The wallet address is not a usable Bitcoin address');
}
