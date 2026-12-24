// Behavioural tests for lib/logger.js: what one line looks like, whatever is
// logged. (What becomes of the files is in logger-files.test.js.) Every case
// drives the public createLogger() API against a real temp directory, because
// what matters is the bytes left on disk.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
    LOG_NAME, FIXED_ISO, fixedClock, HEAD, BASE, createLogger, readRawLines, readEntries, logAndRead, listDir, range,
    writeTicks, seqsIn, eventsIn, runCases,
} = require('./logger-harness');

// --- Line format -----------------------------------------------------------

function writesOneJsonLinePerCall(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    logger.info('share-accepted', { jobId: 'a1', difficulty: 1.5 });
    logger.warn('pool-slow');
    logger.error('pool-error', { attempt: 3, fatal: false, detail: null });

    assert.strictEqual(fs.readFileSync(logger.filePath, 'utf8'), [
        `{"ts":"${FIXED_ISO}","level":"info","event":"share-accepted","jobId":"a1","difficulty":1.5}\n`,
        `{"ts":"${FIXED_ISO}","level":"warn","event":"pool-slow"}\n`,
        `{"ts":"${FIXED_ISO}","level":"error","event":"pool-error","attempt":3,"fatal":false,"detail":null}\n`,
    ].join(''));
}

function exposesResolvedPaths(dir) {
    // Built by hand: path.join would tidy the ".." away before the logger sees it.
    const logger = createLogger({ dir: [dir, 'a', '..', 'logs'].join(path.sep) });
    assert.strictEqual(logger.dir, path.join(dir, 'logs'));
    assert.strictEqual(logger.filePath, path.join(dir, 'logs', LOG_NAME));

    // Relative paths resolve against the working directory; move it into the
    // temp dir so nothing can ever land in the project.
    const previousCwd = process.cwd();
    process.chdir(dir);
    try {
        const relative = createLogger({ dir: 'relative-logs', fileName: 'custom.log' });
        assert.ok(path.isAbsolute(relative.dir));
        assert.strictEqual(relative.dir, path.resolve('relative-logs'));
        assert.strictEqual(relative.filePath, path.resolve('relative-logs', 'custom.log'));
    } finally {
        process.chdir(previousCwd);
    }

    const custom = createLogger({ dir, fileName: 'custom.log', now: fixedClock });
    const { info } = custom; // methods must not depend on `this`
    info('detached');
    assert.deepStrictEqual(listDir(dir), ['custom.log']);
    assert.deepStrictEqual(eventsIn(dir, 'custom.log'), ['detached']);
}

function fallsBackToSystemClock(dir) {
    const brokenClocks = [
        undefined, 'not a function', () => { throw new Error('clock exploded'); },
        () => new Date(NaN), () => 'not a date', () => null, () => ({ toISOString: () => 42 }),
    ];
    const before = Date.now();
    for (const now of brokenClocks) {
        const logger = createLogger({ dir, now });
        assert.doesNotThrow(() => logger.info('tick'));
    }
    const after = Date.now();

    const entries = readEntries(path.join(dir, LOG_NAME));
    assert.strictEqual(entries.length, brokenClocks.length);
    for (const entry of entries) {
        const time = Date.parse(entry.ts);
        assert.strictEqual(new Date(time).toISOString(), entry.ts, 'ts is a full ISO timestamp');
        assert.ok(time >= before && time <= after, 'ts comes from the system clock');
    }
}

function keepsReservedKeysAndKeyOrder(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const fields = { ts: 'fake', level: 'fake', event: 'fake', kept: 1 };
    logger.info('evt', fields);
    // Integer-like keys are enumerated first by JS objects; they must still
    // come after ts/level/event in the written text.
    logger.info('evt', { 7: 'seven', b: 2 });
    logger.info('evt', JSON.parse('{"__proto__":{"polluted":true},"ok":1}'));

    assert.deepStrictEqual(readRawLines(logger.filePath), [
        `${HEAD},"kept":1}`,
        `${HEAD},"7":"seven","b":2}`,
        `${HEAD},"__proto__":{"polluted":true},"ok":1}`,
    ]);
    assert.deepStrictEqual(fields, { ts: 'fake', level: 'fake', event: 'fake', kept: 1 }, 'caller fields untouched');
    assert.strictEqual({}.polluted, undefined, 'no prototype pollution');
}

// --- Field value conversions -----------------------------------------------

function convertsErrors(dir) {
    const logger = createLogger({ dir, now: fixedClock });

    class PoolError extends Error {
        constructor(message) {
            super(message);
            this.name = 'PoolError';
            this.code = 'ECONNRESET';
        }
    }
    const err = new PoolError('pool went away');
    const described = logAndRead(logger, { err }).err;
    assert.deepStrictEqual(described, {
        name: 'PoolError',
        message: 'pool went away',
        stack: err.stack.slice(0, 2000),
    });
    assert.deepStrictEqual(Object.keys(described), ['name', 'message', 'stack']);

    const deep = new Error('deep');
    deep.stack = `Error: deep\n${'    at frame (file.js:1:1)\n'.repeat(200)}`;
    const cut = logAndRead(logger, { deep }).deep.stack;
    assert.strictEqual(cut.length, 2000);
    assert.strictEqual(cut, deep.stack.slice(0, 2000), 'the stack is cut, without a marker');

    const wordy = logAndRead(logger, { err: new Error('m'.repeat(2500)) }).err;
    assert.strictEqual(wordy.message, `${'m'.repeat(2000)}...[truncated]`);
    assert.ok(wordy.stack.length <= 2000);

    const nested = logAndRead(logger, { ctx: { cause: new RangeError('inner') }, list: [new Error('in array')] });
    assert.strictEqual(nested.ctx.cause.name, 'RangeError');
    assert.strictEqual(nested.ctx.cause.message, 'inner');
    assert.strictEqual(nested.list[0].message, 'in array');
}

function convertsUnusualErrors(dir) {
    const logger = createLogger({ dir, now: fixedClock });

    const odd = new Error('odd');
    odd.name = 42;
    odd.stack = undefined;
    assert.deepStrictEqual(logAndRead(logger, { odd }).odd, { name: '42', message: 'odd', stack: '' });

    // An error from another realm fails `instanceof Error` but is still an error.
    const foreign = vm.runInNewContext('new TypeError("other realm")');
    assert.deepStrictEqual(
        logAndRead(logger, { foreign }).foreign,
        { name: 'TypeError', message: 'other realm', stack: foreign.stack.slice(0, 2000) }
    );

    // Old-style errors inherit from Error.prototype without being native ones.
    const legacy = Object.create(Error.prototype);
    legacy.name = 'LegacyError';
    legacy.message = 'old style';
    assert.deepStrictEqual(
        logAndRead(logger, { legacy }).legacy,
        { name: 'LegacyError', message: 'old style', stack: '' }
    );

    const explode = { get() { throw new Error('no message for you'); } };
    const guarded = new Error('hidden');
    const guardedStack = guarded.stack; // read once so V8 formats and keeps it
    Object.defineProperty(guarded, 'message', explode);
    assert.deepStrictEqual(
        logAndRead(logger, { guarded }).guarded,
        { name: 'Error', message: '', stack: guardedStack.slice(0, 2000) },
        'a property that throws costs only that property'
    );

    // V8 formats the stack on first access and reads `message` to do it, so
    // here even touching `.stack` throws. The record must still be written.
    const lazy = new Error('hidden');
    Object.defineProperty(lazy, 'message', explode);
    const lazyEntry = logAndRead(logger, { lazy, after: 'still logged' });
    assert.strictEqual(lazyEntry.lazy.name, 'Error');
    assert.strictEqual(lazyEntry.lazy.message, '');
    assert.strictEqual(typeof lazyEntry.lazy.stack, 'string');
    assert.strictEqual(lazyEntry.after, 'still logged');
}

function convertsBytesBigIntsAndDates(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const entry = logAndRead(logger, {
        big: 2n ** 70n,
        negative: -5n,
        hash: Buffer.from('00ff10ab', 'hex'),
        empty: Buffer.alloc(0),
        fits: Buffer.alloc(128, 1),
        long: Buffer.alloc(300, 0xab),
        bytes: new Uint8Array([1, 2, 255]),
        slice: new Uint8Array([9, 1, 2, 9]).subarray(1, 3),
        when: new Date(FIXED_ISO),
        never: new Date(NaN),
        ratio: 1.5,
        nan: NaN,
        flag: true,
        nothing: null,
    });

    assert.deepStrictEqual(entry, {
        ...BASE,
        big: '1180591620717411303424',
        negative: '-5',
        hash: '00ff10ab',
        empty: '',
        fits: '01'.repeat(128),
        long: 'ab'.repeat(128),
        bytes: '0102ff',
        slice: '0102',
        when: FIXED_ISO,
        never: null,
        ratio: 1.5,
        nan: null,
        flag: true,
        nothing: null,
    });
    assert.strictEqual(entry.long.length, 256, 'hex is cut to 256 characters');
}

function truncatesLongStrings(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const exact = 's'.repeat(2000);
    const astral = `a${'\u{1F600}'.repeat(1500)}`; // the cut lands inside a surrogate pair
    const entry = logAndRead(logger, {
        exact,
        over: `${exact}!`,
        nested: { list: ['t'.repeat(5000)] },
        astral,
    });

    assert.strictEqual(entry.exact, exact, '2000 characters are written in full');
    assert.strictEqual(entry.over, `${exact}...[truncated]`);
    assert.strictEqual(entry.nested.list[0], `${'t'.repeat(2000)}...[truncated]`);
    assert.strictEqual(entry.astral, `${astral.slice(0, 2000)}...[truncated]`);
}

function dropsFunctionsSymbolsAndUndefined(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    logger.info('evt', { fn: () => 1, sym: Symbol('s'), undef: undefined, [Symbol('key')]: 1, kept: 'yes' });
    logger.info('evt', { outer: { fn() {}, sym: Symbol('s'), undef: undefined, kept: 1 } });
    // Inside an array a dropped value keeps its slot, as JSON.stringify does.
    logger.info('evt', { list: [1, undefined, () => 1, Symbol('s'), 2] });

    assert.deepStrictEqual(readRawLines(logger.filePath), [
        `${HEAD},"kept":"yes"}`,
        `${HEAD},"outer":{"kept":1}}`,
        `${HEAD},"list":[1,null,null,null,2]}`,
    ]);
}

function marksCircularReferences(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const node = { name: 'node' };
    node.self = node;
    const list = [1];
    list.push(list);
    const first = { name: 'first' };
    first.second = { name: 'second', first };
    const fields = { node, list, first };
    fields.me = fields;

    assert.deepStrictEqual(logAndRead(logger, fields), {
        ...BASE,
        node: { name: 'node', self: '[circular]' },
        list: [1, '[circular]'],
        first: { name: 'first', second: { name: 'second', first: '[circular]' } },
        me: '[circular]',
    });
    assert.strictEqual(node.self, node, 'the caller object is not modified');

    // The same object in two places is repetition, not a cycle.
    const shared = { v: 1 };
    assert.deepStrictEqual(logAndRead(logger, { a: shared, b: shared, both: [shared, shared] }), {
        ...BASE,
        a: { v: 1 },
        b: { v: 1 },
        both: [{ v: 1 }, { v: 1 }],
    });
}

function limitsNestingDepth(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const level4 = {
        l5: { l6: 'too deep' },
        list: [1],
        leaf: 'kept',
        err: new Error('still described'),
        bytes: Buffer.from('ff', 'hex'),
    };
    const entry = logAndRead(logger, {
        l1: { l2: { l3: { l4: level4 } } },
        arrays: [[[[['too deep']]]]],
        allowed: { l2: { l3: { l4: { leaf: 1 } } } },
    });

    const fourth = entry.l1.l2.l3.l4;
    assert.strictEqual(fourth.l5, '[depth]', 'an object below the fourth level is replaced');
    assert.strictEqual(fourth.list, '[depth]', 'an array below the fourth level is replaced');
    assert.strictEqual(fourth.leaf, 'kept', 'plain values are never replaced');
    assert.strictEqual(fourth.err.message, 'still described');
    assert.strictEqual(fourth.bytes, 'ff');
    assert.deepStrictEqual(entry.arrays, [[[['[depth]']]]]);
    assert.deepStrictEqual(entry.allowed, { l2: { l3: { l4: { leaf: 1 } } } }, 'four levels are written in full');
}

function isolatesUnreadableValues(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const keyless = new Proxy({}, { ownKeys() { throw new Error('no keys'); } });

    const entry = logAndRead(logger, {
        get bad() { throw new Error('getter exploded'); },
        revoked: revocable.proxy,
        keyless,
        weird: { toJSON() { throw new Error('never called'); }, v: 1 },
        ok: 1,
    });
    assert.deepStrictEqual(entry, {
        ...BASE,
        bad: '[unreadable]',
        revoked: '[unreadable]',
        keyless: '[unreadable]',
        weird: { v: 1 },
        ok: 1,
    });

    // When the fields object itself cannot be read the event is still recorded.
    assert.deepStrictEqual(logAndRead(logger, keyless), { ...BASE, fields: '[unreadable]' });
    assert.deepStrictEqual(logAndRead(logger, revocable.proxy), { ...BASE, fields: '[unreadable]' });
}

function acceptsFieldsThatAreNotPlainObjects(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const samples = [
        [undefined, `${HEAD}}`],
        [null, `${HEAD}}`],
        ['text', `${HEAD},"value":"text"}`],
        [42, `${HEAD},"value":42}`],
        [false, `${HEAD},"value":false}`],
        [7n, `${HEAD},"value":"7"}`],
        [[1, 'two'], `${HEAD},"value":[1,"two"]}`],
        [Buffer.from('beef', 'hex'), `${HEAD},"value":"beef"}`],
        [new Date(FIXED_ISO), `${HEAD},"value":"${FIXED_ISO}"}`],
        [new (class Job { constructor() { this.id = 9; } })(), `${HEAD},"value":{"id":9}}`],
        [Object.assign(Object.create(null), { bare: true }), `${HEAD},"bare":true}`],
        [() => 1, `${HEAD}}`],
        [Symbol('s'), `${HEAD}}`],
    ];
    for (const [fields] of samples) {
        assert.doesNotThrow(() => logger.info('evt', fields));
    }
    assert.deepStrictEqual(readRawLines(logger.filePath), samples.map(([, line]) => line));

    // The most likely slip: passing the error itself instead of { error }.
    const err = new TypeError('bad fields');
    assert.deepStrictEqual(logAndRead(logger, err), {
        ...BASE,
        error: { name: 'TypeError', message: 'bad fields', stack: err.stack.slice(0, 2000) },
    });
}

function acceptsEventsThatAreNotStrings(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    // [event passed in, event written]
    const samples = [
        [42, '42'], [0, '0'], [null, 'null'], [undefined, 'undefined'], [true, 'true'], [9n, '9'], ['', ''],
        [{ a: 1 }, '[object Object]'], [['a', 'b'], 'a,b'], [Symbol('s'), 'Symbol(s)'],
        [new Error('boom'), 'Error: boom'],
        [Object.create(null), '[invalid event]'],
        [{ toString() { throw new Error('nope'); } }, '[invalid event]'],
        ['e'.repeat(2001), `${'e'.repeat(2000)}...[truncated]`],
    ];
    for (const [event] of samples) {
        assert.doesNotThrow(() => logger.info(event, { n: 1 }));
    }
    assert.deepStrictEqual(
        readEntries(logger.filePath),
        samples.map(([, event]) => ({ ts: FIXED_ISO, level: 'info', event, n: 1 }))
    );
}

function writesOneParsableLineForAnyInput(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const circular = { name: 'loop' };
    circular.self = circular;
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const hostile = [
        undefined, null, 0, -0, NaN, Infinity, '', 'text', 'multi\nline\r\n"quoted"\t\\', '\u2028\u2029',
        '\ud83d', 10n, Symbol('s'), () => 1, [], [undefined], {}, Buffer.alloc(3), new Error('e'),
        new Date(NaN), new Map([[1, 2]]), new Set([1]), Object.create(null), /regex/g, new Uint8Array(4),
        circular, revocable.proxy, { get bad() { throw new Error('getter'); } }, 'x'.repeat(5000),
    ];

    for (const value of hostile) {
        assert.doesNotThrow(() => logger.info(value, { n: 1 }), 'as event');
        assert.doesNotThrow(() => logger.warn('evt', value), 'as fields');
        assert.doesNotThrow(() => logger.error('evt', { value, list: [value], deep: { value } }), 'as a field value');
    }

    const lines = readRawLines(logger.filePath);
    assert.strictEqual(lines.length, hostile.length * 3, 'exactly one line per call');
    for (const line of lines) {
        assert.ok(line.startsWith(`{"ts":"${FIXED_ISO}","level":"`), 'ts and level lead every line');
        assert.strictEqual(typeof JSON.parse(line).event, 'string');
    }
}

// Characters a text viewer acts on instead of showing them: a line separator
// that starts a "new line" inside a record, a direction override that shows
// text in another order than it is written, a character without width. In the
// file they are spelled out; a JSON parser gives them back as they were.
function spellsOutCharactersAViewerWouldActOn(dir) {
    const logger = createLogger({ dir, now: fixedClock });
    const tricky = ['\u007f', '\u0085', '\u009b', '\u2028', '\u2029', '\u202e', '\u2066', '\u200b', '\u200d', '\ufeff', '\u00ad',
        '\u{e0001}'];
    const text = `a${tricky.join('b')}c`;
    logger.info('evt\u2028', { text, 'key\u202e': 1, list: [text], error: new Error(text) });
    const raw = fs.readFileSync(logger.filePath, 'utf8');
    assert.strictEqual(raw.split('\n').length, 2, 'one record, one line');
    for (const char of tricky) {
        assert.ok(!raw.includes(char), `U+${char.codePointAt(0).toString(16)} is in the file as it is`);
    }
    assert.ok(raw.includes('a\\u007fb\\u0085b\\u009bb\\u2028b\\u2029b\\u202eb'), 'spelled out the way JSON spells them');
    assert.ok(raw.includes('\\udb40\\udc01'), 'also a character outside the basic plane');
    const entry = JSON.parse(raw);
    assert.deepStrictEqual([entry.event, entry.text, entry['key\u202e'], entry.list, entry.error.message],
        ['evt\u2028', text, 1, [text], text], 'a parser gives everything back unchanged');

    // Ordinary text in any script is left as it is.
    const plain = '比特幣 ünïcödé 🚀 кириллица';
    logger.info('evt', { plain });
    assert.ok(fs.readFileSync(logger.filePath, 'utf8').includes(`"plain":"${plain}"`));
    // The copy for the console is the same line.
    const mirrored = [];
    createLogger({ dir, now: fixedClock, mirror: (line) => mirrored.push(line) }).info('evt', { text: 'x\u2028y' });
    assert.deepStrictEqual(mirrored, [`${HEAD},"text":"x\\u2028y"}`]);
}

// --- Options ---------------------------------------------------------------

function rejectsAMissingDirectoryOption() {
    for (const options of [undefined, null, 'logs', {}, { dir: '' }, { dir: 42 }]) {
        assert.throws(() => createLogger(options), TypeError);
    }
}

function ignoresInvalidOptionalSettings(dir) {
    const invalid = [
        { fileName: '', maxBytes: 'big', maxFiles: 'many', fs: null, mirror: 'console' },
        { fileName: 7, maxBytes: 0, maxFiles: NaN },
        { maxBytes: -1 },
        { maxBytes: NaN },
    ];
    invalid.forEach((options, index) => {
        const sub = path.join(dir, `case${index}`);
        const logger = createLogger({ ...options, dir: sub, now: fixedClock });
        assert.doesNotThrow(() => writeTicks(logger, 11, 30));
        assert.deepStrictEqual(listDir(sub), [LOG_NAME], 'defaults apply: 20 short lines are far below 1 MiB');
        assert.deepStrictEqual(seqsIn(sub, LOG_NAME), range(11, 30));
    });
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    writesOneJsonLinePerCall, exposesResolvedPaths, fallsBackToSystemClock, keepsReservedKeysAndKeyOrder,
    convertsErrors, convertsUnusualErrors, convertsBytesBigIntsAndDates, truncatesLongStrings,
    dropsFunctionsSymbolsAndUndefined, marksCircularReferences, limitsNestingDepth, isolatesUnreadableValues,
    acceptsFieldsThatAreNotPlainObjects, acceptsEventsThatAreNotStrings, writesOneParsableLineForAnyInput,
    spellsOutCharactersAViewerWouldActOn,
    rejectsAMissingDirectoryOption, ignoresInvalidOptionalSettings,
];

module.exports = function run() {
    runCases('logger', CASES, 'line format, value conversions, options');
};
