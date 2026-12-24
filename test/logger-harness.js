// Shared by logger.test.js and logger-files.test.js: a fixed clock, a disk that
// does not refuse for a moment, readers for the files a logger leaves behind,
// and the runner that gives every case a temp directory of its own.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLogger: createRealLogger } = require('../lib/logger');

const LOG_NAME = 'moonshot.log';
const FIXED_ISO = '2026-01-02T03:04:05.678Z';
const fixedClock = () => new Date(FIXED_ISO);
// Start of every line logged as info('evt', ...) under the fixed clock.
const HEAD = `{"ts":"${FIXED_ISO}","level":"info","event":"evt"`;
const BASE = { ts: FIXED_ISO, level: 'info', event: 'evt' };

function fsError(code) {
    return Object.assign(new Error(`${code}: simulated failure`), { code });
}

// The cases work on real files. On Windows another program (a virus scanner,
// the search index) can hold a file for a moment just after it was written,
// and the disk then refuses to move it or to empty it. The logger puts that
// work off until the next line: by design, and the cases about it refuse on
// purpose, with an fs of their own. For everything else the disk is asked
// again for a moment. So a case meets the same disk on every run, and a case
// that fails has failed: none is run a second time.
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const BUSY_TRIES = 40;
const BUSY_PAUSE_MS = 25;

function sleep(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// `call`, made again while the disk says that it is busy: BUSY_TRIES times at most.
function patient(call, pause = sleep) {
    return (...args) => {
        for (let attempt = 1; ; attempt++) {
            try {
                return call(...args);
            } catch (err) {
                if (attempt >= BUSY_TRIES || !err || !BUSY_CODES.has(err.code)) throw err;
                pause(BUSY_PAUSE_MS);
            }
        }
    };
}

// Every call that lib/logger.js makes on the disk.
const DISK_CALLS = ['appendFileSync', 'mkdirSync', 'renameSync', 'statSync', 'truncateSync'];
const steadyFs = { ...fs, ...Object.fromEntries(DISK_CALLS.map((name) => [name, patient(fs[name])])) };

// The options of a logger on the steady disk, unless the case names a disk of its own.
function onSteadyDisk(options) {
    const named = options === null || typeof options !== 'object' || 'fs' in options;
    return named ? options : { ...options, fs: steadyFs };
}

function createLogger(options) {
    return createRealLogger(onSteadyDisk(options));
}

// Reading goes through JSON.parse on purpose: "every written line parses" is
// then enforced by each case that looks at a file, not by one dedicated case.
function readRawLines(filePath) {
    const text = fs.readFileSync(filePath, 'utf8');
    if (text === '') return [];
    assert.ok(text.endsWith('\n'), `${path.basename(filePath)} ends with a newline`);
    const lines = text.slice(0, -1).split('\n');
    lines.forEach((line) => JSON.parse(line));
    return lines;
}

function readEntries(filePath) {
    return readRawLines(filePath).map((line) => JSON.parse(line));
}

// Logs one info line and returns it parsed, so conversion cases stay short.
function logAndRead(logger, fields) {
    logger.info('evt', fields);
    return readEntries(logger.filePath).at(-1);
}

function listDir(dir) {
    return fs.readdirSync(dir).sort();
}

function range(from, to) {
    return Array.from({ length: to - from + 1 }, (_unused, index) => from + index);
}

// A tick line with a two-digit seq is exactly 73 bytes, so a 300-byte file
// holds four of them and the fifth forces a rotation.
function writeTicks(logger, from, to) {
    for (let seq = from; seq <= to; seq++) logger.info('tick', { seq });
}

function seqsIn(dir, name) {
    return readEntries(path.join(dir, name)).map((entry) => entry.seq);
}

function eventsIn(dir, name) {
    return readEntries(path.join(dir, name)).map((entry) => entry.event);
}

/**
 * Runs logger cases, each in a temp directory of its own.
 * @param {string} label  name of the test group, for the summary line
 * @param {Function[]} cases  each takes the directory it may write to
 * @param {string} summary  what the cases cover
 * @throws {assert.AssertionError} from the first case that fails
 */
function runCases(label, cases, summary) {
    // A fresh directory per case keeps them independent of each other.
    for (const testCase of cases) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-logger-'));
        try {
            testCase(dir);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    }
    process.stdout.write(`  ${label}: ${cases.length} cases passed (${summary})\n`);
}

module.exports = {
    LOG_NAME, FIXED_ISO, fixedClock, HEAD, BASE, fsError, BUSY_TRIES, BUSY_PAUSE_MS, patient, DISK_CALLS, steadyFs,
    onSteadyDisk, createLogger, readRawLines, readEntries, logAndRead, listDir, range, writeTicks, seqsIn, eventsIn,
    runCases,
};
