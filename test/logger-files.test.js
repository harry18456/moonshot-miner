// Behavioural tests for lib/logger.js: what becomes of the files. Rotation,
// write failures and the second file for chosen events. (What one line looks
// like is in logger.test.js.) Every case drives the public createLogger() API
// against a real temp directory, because what matters is the bytes left on disk.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    LOG_NAME, FIXED_ISO, fixedClock, HEAD, BASE, fsError, BUSY_TRIES, BUSY_PAUSE_MS, patient, DISK_CALLS, steadyFs,
    onSteadyDisk, createLogger, readRawLines, readEntries, listDir, range, writeTicks, seqsIn, eventsIn, runCases,
} = require('./logger-harness');

// --- The disk under the cases ----------------------------------------------

// A refusal that passes is not seen by the logger. One that stays is, and so
// is every other error, at once.
function asksABusyDiskAgainForAMomentOnly() {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
        const pauses = [];
        let calls = 0;
        const call = patient((value) => {
            calls += 1;
            if (calls < 3) throw fsError(code);
            return value * 2;
        }, (ms) => pauses.push(ms));
        assert.strictEqual(call(21), 42, code);
        assert.deepStrictEqual([calls, pauses], [3, [BUSY_PAUSE_MS, BUSY_PAUSE_MS]], code);
    }
    for (const [code, tries] of [['EBUSY', BUSY_TRIES], ['ENOSPC', 1], ['ENOENT', 1], [undefined, 1]]) {
        let calls = 0;
        const failing = patient(() => {
            calls += 1;
            throw fsError(code);
        }, () => {});
        assert.throws(failing, { code }, String(code));
        assert.strictEqual(calls, tries, String(code));
    }
    assert.ok(BUSY_TRIES * BUSY_PAUSE_MS <= 1000, 'a disk that stays busy costs a case a second at most');

    // Every call of the logger on the disk is one of the patient ones.
    const source = fs.readFileSync(require.resolve('../lib/logger'), 'utf8');
    const called = [...new Set(Array.from(source.matchAll(/\bfs\.(\w+)\(/g), (match) => match[1]))].sort();
    assert.deepStrictEqual(called, DISK_CALLS);
    for (const name of DISK_CALLS) assert.notStrictEqual(steadyFs[name], fs[name], name);

    // A logger gets that disk when the case names none, and no other one.
    assert.deepStrictEqual(onSteadyDisk({ dir: 'logs', maxBytes: 300 }), { dir: 'logs', maxBytes: 300, fs: steadyFs });
    for (const own of [{ dir: 'logs', fs }, { dir: 'logs', fs: null }, undefined, null, 'logs']) {
        assert.strictEqual(onSteadyDisk(own), own);
    }
}

// --- Rotation --------------------------------------------------------------

function rotatesAndKeepsTheNewestFiles(dir) {
    // 3.7 is rounded down: a fraction must neither add nor remove a file.
    for (const maxFiles of [3, 3.7]) {
        const sub = path.join(dir, `keep${maxFiles}`);
        const logger = createLogger({ dir: sub, now: fixedClock, maxBytes: 300, maxFiles });
        for (let seq = 11; seq <= 50; seq++) {
            logger.info('tick', { seq });
            assert.ok(fs.readdirSync(sub).length <= 3, `never more than maxFiles files (seq ${seq})`);
            assert.strictEqual(readEntries(logger.filePath).at(-1).seq, seq, 'the newest line is in the current file');
        }

        assert.deepStrictEqual(listDir(sub), [LOG_NAME, `${LOG_NAME}.1`, `${LOG_NAME}.2`]);
        assert.deepStrictEqual(seqsIn(sub, `${LOG_NAME}.2`), range(39, 42), 'oldest file still kept');
        assert.deepStrictEqual(seqsIn(sub, `${LOG_NAME}.1`), range(43, 46));
        assert.deepStrictEqual(seqsIn(sub, LOG_NAME), range(47, 50), 'newest lines');
        for (const name of listDir(sub)) {
            assert.ok(fs.statSync(path.join(sub, name)).size <= 300, `${name} stays within maxBytes`);
        }
    }
}

function rotatesOnlyWhenTheLineWouldNotFit(dir) {
    const lineBytes = Buffer.byteLength(`{"ts":"${FIXED_ISO}","level":"info","event":"tick","seq":10}\n`);
    const logger = createLogger({ dir, now: fixedClock, maxBytes: lineBytes * 2, maxFiles: 3 });

    writeTicks(logger, 10, 11);
    assert.deepStrictEqual(listDir(dir), [LOG_NAME], 'filling the file exactly does not rotate');
    assert.strictEqual(fs.statSync(logger.filePath).size, lineBytes * 2);

    writeTicks(logger, 12, 12);
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), [10, 11]);
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [12]);
}

function truncatesWhenOnlyOneFileIsKept(dir) {
    // Values below the minimum of 1 are clamped rather than rejected.
    for (const maxFiles of [1, 0, -3]) {
        const sub = path.join(dir, `keep${maxFiles}`);
        const logger = createLogger({ dir: sub, now: fixedClock, maxBytes: 300, maxFiles });
        writeTicks(logger, 11, 20);
        assert.deepStrictEqual(listDir(sub), [LOG_NAME], `maxFiles ${maxFiles} keeps a single file`);
        assert.deepStrictEqual(seqsIn(sub, LOG_NAME), [19, 20], 'truncated twice, newest lines kept');
    }
}

function keepsAppendingWhenTruncationFails(dir) {
    let locked = true;
    const lockingFs = {
        ...steadyFs,
        truncateSync: (...args) => {
            if (locked) throw fsError('EBUSY');
            return steadyFs.truncateSync(...args);
        },
    };
    const logger = createLogger({ dir, fs: lockingFs, now: fixedClock, maxBytes: 300, maxFiles: 1 });

    assert.doesNotThrow(() => writeTicks(logger, 11, 16));
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), range(11, 16), 'no line is dropped while the file cannot be cleared');

    locked = false;
    writeTicks(logger, 17, 17);
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [17], 'cleared as soon as that works again');
    assert.deepStrictEqual(listDir(dir), [LOG_NAME]);
}

function keepsExactlyTwoFiles(dir) {
    const logger = createLogger({ dir, now: fixedClock, maxBytes: 300, maxFiles: 2 });
    writeTicks(logger, 11, 22);
    assert.deepStrictEqual(listDir(dir), [LOG_NAME, `${LOG_NAME}.1`]);
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(15, 18));
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), range(19, 22));
}

function givesAnOversizedLineItsOwnFile(dir) {
    const logger = createLogger({ dir, now: fixedClock, maxBytes: 300, maxFiles: 3 });
    const big = 'x'.repeat(1000);

    logger.info('huge', { big });
    assert.deepStrictEqual(listDir(dir), [LOG_NAME], 'an empty file is not rotated away');
    assert.ok(fs.statSync(logger.filePath).size > 300, 'the line is written although it exceeds maxBytes');

    logger.info('small');
    logger.info('huge', { big });
    assert.deepStrictEqual(listDir(dir), [LOG_NAME, `${LOG_NAME}.1`, `${LOG_NAME}.2`]);
    assert.deepStrictEqual(eventsIn(dir, `${LOG_NAME}.2`), ['huge']);
    assert.deepStrictEqual(eventsIn(dir, `${LOG_NAME}.1`), ['small']);
    assert.deepStrictEqual(readEntries(logger.filePath), [{ ts: FIXED_ISO, level: 'info', event: 'huge', big }]);

    // A file that exists but is empty is not worth an archive slot either.
    const sub = path.join(dir, 'empty');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, LOG_NAME), '');
    createLogger({ dir: sub, now: fixedClock, maxBytes: 300, maxFiles: 3 }).info('huge', { big });
    assert.deepStrictEqual(listDir(sub), [LOG_NAME]);
}

function continuesAnExistingFile(dir) {
    writeTicks(createLogger({ dir, now: fixedClock, maxBytes: 300 }), 11, 13);

    // A restart must count what is already on disk, or the file would grow
    // past maxBytes before the first rotation.
    const restarted = createLogger({ dir, now: fixedClock, maxBytes: 300 });
    writeTicks(restarted, 14, 15);
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(11, 14));
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [15]);
}

function countsBytesNotCharacters(dir) {
    const logger = createLogger({ dir, now: fixedClock, maxBytes: 300, maxFiles: 3 });
    // 40 characters but 120 bytes: two such lines are 226 characters yet 386
    // bytes, so they only share a file if the logger counts characters.
    const note = '\u7926'.repeat(40);
    for (let count = 0; count < 3; count++) logger.info('evt', { note });

    assert.deepStrictEqual(listDir(dir), [LOG_NAME, `${LOG_NAME}.1`, `${LOG_NAME}.2`]);
    for (const name of listDir(dir)) {
        assert.deepStrictEqual(readEntries(path.join(dir, name)), [{ ...BASE, note }]);
        assert.ok(fs.statSync(path.join(dir, name)).size <= 300, `${name} stays within maxBytes`);
    }
}

function keepsArchivesWhileTheCurrentFileIsLocked(dir) {
    const current = path.join(dir, LOG_NAME);
    let locked = false;
    // A viewer tailing the live log on Windows makes it impossible to rename.
    const lockingFs = {
        ...steadyFs,
        renameSync: (from, to) => {
            if (locked && from === current) throw fsError('EBUSY');
            return steadyFs.renameSync(from, to);
        },
    };
    const logger = createLogger({ dir, fs: lockingFs, now: fixedClock, maxBytes: 300, maxFiles: 3 });

    writeTicks(logger, 11, 19); // .2 = 11-14, .1 = 15-18, current = 19
    locked = true;
    assert.doesNotThrow(() => writeTicks(logger, 20, 24)); // rotation is due at 23 and again at 24
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), range(19, 24), 'no line is lost: they pile up in the current file');
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.2`), range(15, 18), 'failed rotations do not eat the archives');

    locked = false;
    writeTicks(logger, 25, 25);
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [25], 'rotation is retried as soon as the next line arrives');
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(19, 24));
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.2`), range(15, 18));
}

function stopsRotatingWhenAnArchiveCannotMove(dir) {
    const oldest = path.join(dir, `${LOG_NAME}.2`);
    let locked = false;
    // The oldest archive is open in a viewer: nothing can be moved onto it.
    const lockingFs = {
        ...steadyFs,
        renameSync: (from, to) => {
            if (locked && to === oldest) throw fsError('EPERM');
            return steadyFs.renameSync(from, to);
        },
    };
    const logger = createLogger({ dir, fs: lockingFs, now: fixedClock, maxBytes: 300, maxFiles: 3 });

    writeTicks(logger, 11, 22); // .2 = 11-14, .1 = 15-18, current = 19-22 (full)
    locked = true;
    assert.doesNotThrow(() => writeTicks(logger, 23, 24));
    // Moving the current file onto .1 anyway would have erased 15-18 for good.
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.2`), range(11, 14));
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(15, 18), 'a stuck archive is not overwritten');
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), range(19, 24));

    locked = false;
    writeTicks(logger, 25, 25);
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.2`), range(15, 18));
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(19, 24));
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [25]);
}

// --- Failure handling ------------------------------------------------------

function recoversFromAppendFailures(dir) {
    let failing = true;
    let attempts = 0;
    const flakyFs = {
        ...steadyFs,
        appendFileSync: (...args) => {
            attempts += 1;
            if (failing) throw fsError('ENOSPC');
            return steadyFs.appendFileSync(...args);
        },
    };
    const logger = createLogger({ dir, fs: flakyFs, now: fixedClock });

    assert.doesNotThrow(() => logger.error('lost-1', { n: 1 }));
    assert.doesNotThrow(() => logger.error('lost-2', { n: 2 }));
    assert.strictEqual(attempts, 2, 'every call tries the disk again');
    assert.ok(!fs.existsSync(logger.filePath), 'failed writes leave nothing behind');

    failing = false;
    logger.info('back');
    assert.deepStrictEqual(eventsIn(dir, LOG_NAME), ['back']);
}

function restatsAfterAFailedAppend(dir) {
    let failing = true;
    // Writes for real and then reports failure, like a disk that fills up
    // part-way: what the logger believes about the file size is now wrong.
    const lyingFs = {
        ...steadyFs,
        appendFileSync: (...args) => {
            steadyFs.appendFileSync(...args);
            if (failing) throw fsError('ENOSPC');
        },
    };
    const logger = createLogger({ dir, fs: lyingFs, now: fixedClock, maxBytes: 300, maxFiles: 3 });

    assert.doesNotThrow(() => writeTicks(logger, 11, 14)); // 292 bytes reach the disk
    failing = false;
    writeTicks(logger, 15, 15);
    assert.deepStrictEqual(seqsIn(dir, `${LOG_NAME}.1`), range(11, 14), 'rotation used the size found on disk');
    assert.deepStrictEqual(seqsIn(dir, LOG_NAME), [15]);
}

function createsTheDirectoryLazilyAndAgain(dir) {
    const logDir = path.join(dir, 'nested', 'logs');
    const logger = createLogger({ dir: logDir, now: fixedClock, maxBytes: 300 });
    assert.ok(!fs.existsSync(path.join(dir, 'nested')), 'nothing is created before the first write');

    writeTicks(logger, 11, 13);
    assert.deepStrictEqual(seqsIn(logDir, LOG_NAME), [11, 12, 13]);

    fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
    assert.doesNotThrow(() => writeTicks(logger, 14, 15));
    // Both lines share the new file: the size remembered for the deleted one
    // (219 bytes) must not trigger a rotation.
    assert.deepStrictEqual(listDir(logDir), [LOG_NAME]);
    assert.deepStrictEqual(seqsIn(logDir, LOG_NAME), [14, 15]);
}

function survivesADirectoryThatCannotBeCreated(dir) {
    const blocked = path.join(dir, 'logs');
    fs.writeFileSync(blocked, 'a file where the directory should be');
    const logger = createLogger({ dir: blocked, now: fixedClock });

    assert.doesNotThrow(() => logger.error('lost'));
    assert.strictEqual(fs.readFileSync(blocked, 'utf8'), 'a file where the directory should be');

    fs.rmSync(blocked);
    logger.info('back');
    assert.deepStrictEqual(eventsIn(blocked, LOG_NAME), ['back']);
}

function mirrorsFormattedLines(dir) {
    const seen = [];
    const logger = createLogger({ dir, now: fixedClock, mirror: (line) => seen.push(line) });
    logger.info('evt', { n: 1 });
    logger.warn('second');
    assert.strictEqual(seen[0], `${HEAD},"n":1}`, 'the line arrives without its newline');
    assert.deepStrictEqual(seen, readRawLines(logger.filePath));

    const noisy = createLogger({ dir, now: fixedClock, mirror: () => { throw new Error('mirror down'); } });
    assert.doesNotThrow(() => noisy.info('evt'));
    assert.strictEqual(readRawLines(logger.filePath).length, 3, 'the line is on disk although the mirror threw');

    const refused = [];
    const diskless = createLogger({
        dir,
        now: fixedClock,
        fs: { ...steadyFs, appendFileSync: () => { throw fsError('ENOSPC'); } },
        mirror: (line) => refused.push(line),
    });
    diskless.error('evt');
    assert.deepStrictEqual(refused, [`{"ts":"${FIXED_ISO}","level":"error","event":"evt"}`]);
}

// --- A second file for chosen events ---------------------------------------

// Rare records that must outlive a flood of routine ones get a file of their
// own, with the same lines as in the main file.
function keepsACopyOfChosenEvents(dir) {
    const COPY = 'shares.log';
    const logger = createLogger({ dir, now: fixedClock, copy: { fileName: COPY, events: ['share_accepted', 'block_found'] } });
    logger.info('pool_connected', { host: 'a' });
    logger.info('share_accepted', { id: 100 });
    logger.warn('share_rejected', { id: 101 });
    logger.error('block_found', { hash: 'ab' });
    assert.deepStrictEqual(eventsIn(dir, LOG_NAME), ['pool_connected', 'share_accepted', 'share_rejected', 'block_found'],
        'the main file has everything');
    assert.deepStrictEqual(eventsIn(dir, COPY), ['share_accepted', 'block_found'], 'the second file has the chosen events only');
    const main = readRawLines(path.join(dir, LOG_NAME));
    assert.deepStrictEqual(readRawLines(path.join(dir, COPY)), [main[1], main[3]], 'the very same lines');
    assert.deepStrictEqual(listDir(dir), [LOG_NAME, COPY].sort());

    // An event is compared as the text it is written as.
    logger.info({ toString: () => 'share_accepted' }, { id: 102 });
    assert.strictEqual(eventsIn(dir, COPY).length, 3);
    // Names every object inherits are not chosen events.
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) logger.info(name);
    assert.strictEqual(eventsIn(dir, COPY).length, 3);
}

// The second file rotates by its own size, with the limits of the main file.
function rotatesTheCopyByItself(dir) {
    const COPY = 'ticks.log';
    const logger = createLogger({ dir, maxBytes: 300, maxFiles: 2, now: fixedClock, copy: { fileName: COPY, events: ['tick'] } });
    writeTicks(logger, 11, 15); // five ticks: the fifth does not fit a 300-byte file
    assert.deepStrictEqual(listDir(dir), [COPY, `${COPY}.1`, LOG_NAME, `${LOG_NAME}.1`].sort());
    assert.deepStrictEqual(seqsIn(dir, `${COPY}.1`), range(11, 14));
    assert.deepStrictEqual(seqsIn(dir, COPY), [15]);
    // Other events fill the main file and leave the second one alone.
    for (let n = 0; n < 40; n++) logger.info('noise', { n });
    assert.deepStrictEqual(seqsIn(dir, `${COPY}.1`), range(11, 14));
    assert.deepStrictEqual(seqsIn(dir, COPY), [15], 'what was rare is still there');
    assert.ok(!eventsIn(dir, LOG_NAME).includes('tick') && !eventsIn(dir, `${LOG_NAME}.1`).includes('tick'),
        'while the main file has rotated it away');
}

// One file that cannot be written does not cost the line its place in the other.
function writesEachFileWhateverHappensToTheOther(dir) {
    const COPY = 'shares.log';
    const failing = new Set();
    const flakyFs = {
        ...steadyFs,
        appendFileSync: (file, ...rest) => {
            if (failing.has(path.basename(file))) throw fsError('EACCES');
            return steadyFs.appendFileSync(file, ...rest);
        },
    };
    const seen = [];
    const logger = createLogger({
        dir, fs: flakyFs, now: fixedClock, mirror: (line) => seen.push(line), copy: { fileName: COPY, events: ['share'] },
    });
    failing.add(COPY);
    assert.doesNotThrow(() => logger.info('share', { id: 1 }));
    assert.deepStrictEqual(eventsIn(dir, LOG_NAME), ['share']);
    assert.ok(!fs.existsSync(path.join(dir, COPY)));
    failing.clear();
    failing.add(LOG_NAME);
    assert.doesNotThrow(() => logger.info('share', { id: 2 }));
    assert.deepStrictEqual(readEntries(path.join(dir, COPY)).map((entry) => entry.id), [2]);
    assert.deepStrictEqual(readEntries(path.join(dir, LOG_NAME)).map((entry) => entry.id), [1]);
    failing.clear();
    logger.info('share', { id: 3 });
    assert.deepStrictEqual(readEntries(path.join(dir, COPY)).map((entry) => entry.id), [2, 3]);
    assert.deepStrictEqual(readEntries(path.join(dir, LOG_NAME)).map((entry) => entry.id), [1, 3]);
    assert.strictEqual(seen.length, 3, 'the mirror gets a line once, whatever the files do');
}

// Without a usable description there is no second file; nothing else changes.
function ignoresACopyThatIsNotDescribed(dir) {
    const unusable = [
        undefined, null, 'shares.log', 7, [], {}, { fileName: 'shares.log' }, { events: ['evt'] },
        { fileName: '', events: ['evt'] }, { fileName: 7, events: ['evt'] }, { fileName: 'shares.log', events: 'evt' },
        { fileName: 'shares.log', events: [] }, { fileName: 'shares.log', events: [7, null] },
        // The main file under another spelling would get every chosen line twice.
        { fileName: LOG_NAME, events: ['evt'] }, { fileName: `./${LOG_NAME}`, events: ['evt'] },
    ];
    unusable.forEach((copy, index) => {
        const sub = path.join(dir, `case${index}`);
        const logger = createLogger({ dir: sub, now: fixedClock, copy });
        assert.doesNotThrow(() => logger.info('evt', { n: 1 }));
        assert.deepStrictEqual(listDir(sub), [LOG_NAME], JSON.stringify(copy));
        assert.deepStrictEqual(readRawLines(logger.filePath), [`${HEAD},"n":1}`], JSON.stringify(copy));
    });
    // A name is a name in the log folder: it cannot point somewhere else.
    const outside = createLogger({ dir: path.join(dir, 'in'), now: fixedClock, copy: { fileName: '../escaped.log', events: ['evt'] } });
    outside.info('evt');
    assert.deepStrictEqual(listDir(dir).filter((name) => name.includes('escaped')), []);
    assert.deepStrictEqual(listDir(path.join(dir, 'in')), ['escaped.log', LOG_NAME].sort());
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    asksABusyDiskAgainForAMomentOnly,
    rotatesAndKeepsTheNewestFiles, rotatesOnlyWhenTheLineWouldNotFit, truncatesWhenOnlyOneFileIsKept,
    keepsAppendingWhenTruncationFails, keepsExactlyTwoFiles, givesAnOversizedLineItsOwnFile, continuesAnExistingFile,
    countsBytesNotCharacters, keepsArchivesWhileTheCurrentFileIsLocked, stopsRotatingWhenAnArchiveCannotMove,
    recoversFromAppendFailures, restatsAfterAFailedAppend, createsTheDirectoryLazilyAndAgain,
    survivesADirectoryThatCannotBeCreated, mirrorsFormattedLines,
    keepsACopyOfChosenEvents, rotatesTheCopyByItself, writesEachFileWhateverHappensToTheOther,
    ignoresACopyThatIsNotDescribed,
];

module.exports = function run() {
    runCases('logger-files', CASES, 'the disk under the cases, rotation, failure recovery, a second file for chosen events');
};
