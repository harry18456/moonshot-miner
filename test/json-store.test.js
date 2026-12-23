// Behavioural tests for lib/json-store.js. The store guards the user's wallet
// address, so most cases are about what is left on disk when something goes
// wrong: a corrupt file, a locked file, a rename or a write that fails.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJsonStore } = require('../lib/json-store');

const LEGACY_CONFIG = {
    walletAddress: 'bc1q...',
    intensity: 1000,
    minimalMode: false,
    autoStart: true,
    openAtLogin: true,
};

// Byte for byte what electron-store left on disk for existing users: tab
// indentation and no trailing newline.
const LEGACY_TEXT = [
    '{',
    '\t"config": {',
    '\t\t"walletAddress": "bc1q...",',
    '\t\t"intensity": 1000,',
    '\t\t"minimalMode": false,',
    '\t\t"autoStart": true,',
    '\t\t"openAtLogin": true',
    '\t}',
    '}',
].join('\n');

const TMP_SUFFIX = `.${process.pid}.tmp`;

function fsError(code) {
    return Object.assign(new Error(`${code}: simulated failure`), { code });
}

function faultyFs(overrides) {
    return { ...fs, ...overrides };
}

function listDir(dir) {
    return fs.readdirSync(dir).sort();
}

function readText(file) {
    return fs.readFileSync(file, 'utf8');
}

// The store's on-disk format: tab indentation plus a trailing newline.
function serialized(data) {
    return `${JSON.stringify(data, null, '\t')}\n`;
}

// --- Loading and saving ----------------------------------------------------

function startsEmptyWithoutAFile(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });

    assert.strictEqual(store.filePath, file);
    assert.strictEqual(store.loadError, null);
    assert.strictEqual(store.corruptBackupPath, null);
    assert.deepStrictEqual(store.all(), {});
    assert.strictEqual(store.get('config'), undefined);
    assert.strictEqual(store.has('config'), false);
    assert.deepStrictEqual(listDir(dir), [], 'reading never creates the file');

    // Built by hand: path.join would tidy the ".." away before the store sees it.
    const untidy = createJsonStore({ filePath: [dir, 'a', '..', 'config.json'].join(path.sep) });
    assert.strictEqual(untidy.filePath, file, 'filePath is resolved');
}

function roundTripsAcrossInstances(dir) {
    const file = path.join(dir, 'config.json');
    const first = createJsonStore({ filePath: file });
    assert.strictEqual(first.set('config', LEGACY_CONFIG), true);
    assert.strictEqual(first.set('lastShareAt', 1767323045678), true);

    const second = createJsonStore({ filePath: file });
    assert.strictEqual(second.loadError, null);
    assert.deepStrictEqual(second.get('config'), LEGACY_CONFIG);
    assert.strictEqual(second.get('lastShareAt'), 1767323045678);
    assert.strictEqual(second.has('config'), true);
    assert.deepStrictEqual(second.all(), { config: LEGACY_CONFIG, lastShareAt: 1767323045678 });

    assert.strictEqual(second.set('config', { ...LEGACY_CONFIG, intensity: 250 }), true);
    assert.strictEqual(createJsonStore({ filePath: file }).get('config').intensity, 250);
}

function readsTheLegacyElectronStoreFile(dir) {
    const file = path.join(dir, 'config.json');
    assert.strictEqual(
        LEGACY_TEXT,
        JSON.stringify({ config: LEGACY_CONFIG }, undefined, '\t'),
        'the fixture is exactly what the electron-store serializer produced'
    );
    fs.writeFileSync(file, LEGACY_TEXT);

    const store = createJsonStore({ filePath: file });
    assert.strictEqual(store.loadError, null);
    assert.strictEqual(store.corruptBackupPath, null);
    assert.deepStrictEqual(store.get('config'), LEGACY_CONFIG);
    assert.strictEqual(store.has('config'), true);
    assert.strictEqual(readText(file), LEGACY_TEXT, 'loading alone rewrites nothing');

    assert.strictEqual(store.set('lastRunVersion', '1.2.0'), true);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG, lastRunVersion: '1.2.0' }));
    assert.deepStrictEqual(
        createJsonStore({ filePath: file }).all(),
        { config: LEGACY_CONFIG, lastRunVersion: '1.2.0' },
        'the legacy config survives a set of another key'
    );
}

function writesTabIndentedJsonWithATrailingNewline(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    assert.strictEqual(store.set('config', { intensity: 5, tags: ['a'] }), true);

    assert.strictEqual(
        readText(file),
        '{\n\t"config": {\n\t\t"intensity": 5,\n\t\t"tags": [\n\t\t\t"a"\n\t\t]\n\t}\n}\n'
    );
}

function toleratesAByteOrderMarkAndCrlf(dir) {
    const variants = {
        bom: `\uFEFF${LEGACY_TEXT}`,
        crlf: `${LEGACY_TEXT.replace(/\n/g, '\r\n')}\r\n`,
    };
    for (const [name, text] of Object.entries(variants)) {
        const file = path.join(dir, `${name}.json`);
        fs.writeFileSync(file, text);
        const store = createJsonStore({ filePath: file });

        assert.strictEqual(store.loadError, null, `${name}: accepted`);
        assert.deepStrictEqual(store.get('config'), LEGACY_CONFIG);
        assert.strictEqual(store.set('intensity', 1), true);
        assert.strictEqual(
            readText(file),
            serialized({ config: LEGACY_CONFIG, intensity: 1 }),
            `${name}: rewritten in the store's own format`
        );
    }
    assert.deepStrictEqual(listDir(dir), ['bom.json', 'crlf.json'], 'neither was treated as corrupt');
}

function createsMissingDirectories(dir) {
    const file = path.join(dir, 'MoonshotMiner', 'nested', 'config.json');
    const store = createJsonStore({ filePath: file });
    assert.ok(!fs.existsSync(path.join(dir, 'MoonshotMiner')), 'nothing is created before the first write');

    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    assert.deepStrictEqual(listDir(path.dirname(file)), ['config.json']);

    // The directory can also disappear while the app is running.
    fs.rmSync(path.join(dir, 'MoonshotMiner'), { recursive: true, force: true });
    assert.strictEqual(store.set('intensity', 3), true);
    assert.deepStrictEqual(createJsonStore({ filePath: file }).all(), { config: LEGACY_CONFIG, intensity: 3 });
}

function preservesUnknownTopLevelKeys(dir) {
    const file = path.join(dir, 'config.json');
    const existing = {
        config: LEGACY_CONFIG,
        __internal__: { migrations: { version: '1.1.2' } },
        windowBounds: [10, 20, 350, 250],
        nothing: null,
        '\u9322\u5305': 'unicode key',
    };
    fs.writeFileSync(file, JSON.stringify(existing, undefined, '\t'));
    const store = createJsonStore({ filePath: file });

    assert.strictEqual(store.set('config', { ...LEGACY_CONFIG, intensity: 250 }), true);
    assert.strictEqual(store.set('added', true), true);

    const expected = { ...existing, config: { ...LEGACY_CONFIG, intensity: 250 }, added: true };
    assert.strictEqual(readText(file), serialized(expected), 'same keys in the same order, the new key last');
    assert.deepStrictEqual(store.all(), expected);
}

function deletesKeys(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    store.set('config', LEGACY_CONFIG);
    store.set('first', 1);
    store.set('second', 2);

    assert.strictEqual(store.delete('first'), true);
    assert.strictEqual(store.has('first'), false);
    assert.strictEqual(store.get('first'), undefined);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG, second: 2 }));

    // set(key, undefined) is the same operation.
    assert.strictEqual(store.set('second', undefined), true);
    assert.strictEqual(store.has('second'), false);
    assert.deepStrictEqual(createJsonStore({ filePath: file }).all(), { config: LEGACY_CONFIG });

    assert.strictEqual(store.delete('never-set'), true, 'deleting an absent key is not an error');
    assert.deepStrictEqual(store.all(), { config: LEGACY_CONFIG });
}

// --- Copies and values -----------------------------------------------------

function isolatesCallersFromStoredState(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    const stored = { nested: { list: [1, 2] } };

    const input = { nested: { list: [1, 2] } };
    store.set('config', input);
    input.nested.list.push(3);
    input.added = true;
    assert.deepStrictEqual(store.get('config'), stored, 'changing the object passed to set changes nothing');

    const output = store.get('config');
    output.nested.list.push(99);
    const everything = store.all();
    everything.config.nested = 'changed';
    everything.extra = 1;
    assert.deepStrictEqual(store.get('config'), stored, 'changing what get/all returned changes nothing');
    assert.deepStrictEqual(store.all(), { config: stored });
    assert.notStrictEqual(store.get('config'), store.get('config'), 'every read is a fresh copy');

    assert.strictEqual(store.set('other', 1), true);
    assert.deepStrictEqual(createJsonStore({ filePath: file }).all(), { config: stored, other: 1 });
}

function keepsMemoryIdenticalToDisk(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    const when = new Date('2026-01-02T03:04:05.678Z');

    // None of these survive JSON as they are. Getting them back unchanged now
    // and changed after a restart would hide the difference until it bites.
    assert.strictEqual(store.set('stats', { when, missing: undefined, ratio: NaN, list: [1, undefined, 3] }), true);

    const expected = { when: '2026-01-02T03:04:05.678Z', ratio: null, list: [1, null, 3] };
    assert.deepStrictEqual(store.get('stats'), expected);
    assert.deepStrictEqual(createJsonStore({ filePath: file }).get('stats'), expected);
}

function storesFalsyAndUnicodeValues(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    const values = {
        nothing: null,
        zero: 0,
        no: false,
        blank: '',
        list: [],
        object: {},
        '\u8a2d\u5b9a': 'caf\u00e9 \u{1F680} "quoted" back\\slash\nnew line\t\'; DROP TABLE shares;--',
    };
    for (const [key, value] of Object.entries(values)) {
        assert.strictEqual(store.set(key, value), true, key);
        assert.strictEqual(store.has(key), true, `${key} is present although falsy`);
        assert.deepStrictEqual(store.get(key), value);
    }
    assert.deepStrictEqual(createJsonStore({ filePath: file }).all(), values);
}

function handlesLargeValues(dir) {
    const file = path.join(dir, 'config.json');
    const shares = Object.fromEntries(
        Array.from({ length: 10000 }, (_unused, index) => [`share-${index}`, { index, hash: 'ab'.repeat(32) }])
    );
    const store = createJsonStore({ filePath: file });

    assert.strictEqual(store.set('shares', shares), true);
    assert.deepStrictEqual(createJsonStore({ filePath: file }).get('shares'), shares);
}

function rejectsValuesThatCannotBeStored(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    const before = readText(file);

    const circular = { name: 'loop' };
    circular.self = circular;
    const rejected = [
        () => 1, { nested: () => 1 }, 10n, { nested: 10n }, [10n], circular, Symbol('s'), { nested: Symbol('s') },
    ];
    for (const value of rejected) {
        assert.doesNotThrow(() => store.set('config', value));
        assert.strictEqual(store.set('config', value), false, 'an existing key keeps its value');
        assert.strictEqual(store.set('fresh', value), false, 'a new key is not created');
    }
    assert.deepStrictEqual(store.all(), { config: LEGACY_CONFIG });
    assert.strictEqual(readText(file), before, 'nothing was written');
}

// --- Keys ------------------------------------------------------------------

function rejectsInvalidKeys(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    const invalidKeys = [
        '', 0, 1, null, undefined, true, {}, [], ['config'], Symbol('key'), '__proto__', 'constructor', 'prototype',
    ];
    for (const key of invalidKeys) {
        assert.strictEqual(store.set(key, { polluted: true }), false);
        assert.strictEqual(store.get(key), undefined);
        assert.strictEqual(store.has(key), false);
        assert.strictEqual(store.delete(key), false);
    }
    assert.deepStrictEqual(store.all(), {});
    assert.deepStrictEqual(listDir(dir), [], 'a rejected key writes nothing');
    assert.strictEqual({}.polluted, undefined, 'no prototype pollution');

    // Such names can still arrive in a hand-edited file. They stay on disk
    // like any unknown key but cannot be reached through the API.
    fs.writeFileSync(file, '{"__proto__":{"polluted":true},"constructor":1,"prototype":2,"config":{"intensity":5}}');
    const loaded = createJsonStore({ filePath: file });
    assert.strictEqual(loaded.loadError, null);
    assert.strictEqual({}.polluted, undefined, 'no prototype pollution from the file');
    assert.strictEqual(loaded.get('__proto__'), undefined);
    assert.strictEqual(loaded.get('constructor'), undefined);
    assert.strictEqual(loaded.has('prototype'), false);
    assert.deepStrictEqual(loaded.get('config'), { intensity: 5 });

    assert.strictEqual(loaded.set('intensity', 9), true);
    assert.deepStrictEqual(
        Object.keys(JSON.parse(readText(file))),
        ['__proto__', 'constructor', 'prototype', 'config', 'intensity']
    );
}

function ignoresInheritedPropertyNames(dir) {
    const file = path.join(dir, 'config.json');
    const store = createJsonStore({ filePath: file });
    for (const key of ['toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf', '__defineGetter__']) {
        assert.strictEqual(store.get(key), undefined, `${key} is not a stored value`);
        assert.strictEqual(store.has(key), false);
    }

    // They are ordinary keys once something is really stored under them.
    assert.strictEqual(store.set('toString', 'mine'), true);
    assert.strictEqual(store.get('toString'), 'mine');
    assert.strictEqual(store.has('toString'), true);
    assert.strictEqual(createJsonStore({ filePath: file }).get('toString'), 'mine');
    assert.strictEqual(store.delete('toString'), true);
    assert.strictEqual(store.get('toString'), undefined);
}

// --- Files the store cannot use --------------------------------------------

function quarantinesCorruptJson(dir) {
    const file = path.join(dir, 'config.json');
    // A file cut off mid-write, ending in bytes that are not even valid UTF-8:
    // the backup must hold the original bytes, not a re-encoded copy.
    const corrupt = Buffer.concat([
        Buffer.from('{\n\t"config": {\n\t\t"walletAddress": "bc1q...",\n\t\t"intensi'),
        Buffer.from([0xff, 0xfe, 0x00]),
    ]);
    fs.writeFileSync(file, corrupt);

    const before = Date.now();
    const store = createJsonStore({ filePath: file });
    const after = Date.now();

    assert.ok(store.loadError instanceof SyntaxError, 'loadError says why the file was unusable');
    assert.deepStrictEqual(store.all(), {});
    assert.strictEqual(typeof store.corruptBackupPath, 'string');
    assert.ok(store.corruptBackupPath.startsWith(`${file}.corrupt-`));
    const stamp = Number(store.corruptBackupPath.slice(`${file}.corrupt-`.length));
    assert.ok(Number.isInteger(stamp) && stamp >= before && stamp <= after, 'the name carries the time of the move');
    assert.deepStrictEqual(listDir(dir), [path.basename(store.corruptBackupPath)], 'moved, not copied');
    assert.ok(fs.readFileSync(store.corruptBackupPath).equals(corrupt), 'the backup holds the original bytes');

    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG }), 'a later set creates a valid new file');
    assert.ok(fs.readFileSync(store.corruptBackupPath).equals(corrupt), 'the backup survives later writes');
}

function quarantinesRootsThatAreNotObjects(dir) {
    const roots = {
        array: '[1,2]', string: '"text"', null: 'null', number: '42', boolean: 'true', empty: '', blank: ' \n',
    };
    for (const [name, text] of Object.entries(roots)) {
        const file = path.join(dir, `${name}.json`);
        fs.writeFileSync(file, text);
        const store = createJsonStore({ filePath: file });

        assert.ok(store.loadError instanceof Error, `${name}: loadError is set`);
        assert.deepStrictEqual(store.all(), {}, `${name}: the store starts empty`);
        assert.ok(!fs.existsSync(file), `${name}: the file was moved away`);
        assert.strictEqual(typeof store.corruptBackupPath, 'string', `${name}: backup path reported`);
        assert.strictEqual(readText(store.corruptBackupPath), text, `${name}: the backup keeps the content`);
    }
}

function neverWritesOverACorruptFileItCouldNotMoveAside(dir) {
    const file = path.join(dir, 'config.json');
    // Broken by a hand edit: the wallet address is still in there, readable.
    const broken = '{"config": {"walletAddress": "bc1q...",}}';
    fs.writeFileSync(file, broken);
    // A viewer holding the file open on Windows: it can be read and written
    // but not renamed. Saving in place would work - and wipe the file out.
    const lockedFs = faultyFs({ renameSync: () => { throw fsError('EPERM'); } });
    const store = createJsonStore({ filePath: file, fs: lockedFs });

    assert.ok(store.loadError instanceof SyntaxError);
    assert.strictEqual(store.corruptBackupPath, null, 'no backup path is reported when nothing was moved');
    assert.deepStrictEqual(store.all(), {});

    assert.strictEqual(store.set('config', LEGACY_CONFIG), false, 'saving would destroy the only copy');
    assert.strictEqual(store.delete('missing'), false);
    assert.deepStrictEqual(store.get('config'), LEGACY_CONFIG, 'the running app still sees its value');
    assert.deepStrictEqual(listDir(dir), ['config.json'], 'nothing renamed, no temp file');
    assert.strictEqual(readText(file), broken, 'the file is exactly as it was found');

    // The next start finds the lock gone: the file moves aside, saving works.
    const restarted = createJsonStore({ filePath: file });
    assert.strictEqual(readText(restarted.corruptBackupPath), broken);
    assert.strictEqual(restarted.set('config', LEGACY_CONFIG), true);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG }));
}

function neverWritesOverAFileItCouldNotRead(dir) {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, LEGACY_TEXT);

    // [what readFileSync throws, the code loadError must carry]. The last three
    // are not Errors at all: not every fs double throws real ones.
    const failures = [
        [fsError('EACCES'), 'EACCES'],
        [fsError('EBUSY'), 'EBUSY'],
        [fsError('EPERM'), 'EPERM'],
        [fsError('EISDIR'), 'EISDIR'],
        [{ code: 'EACCES' }, 'EACCES'],
        ['locked', undefined],
        [null, undefined],
    ];
    for (const [thrown, code] of failures) {
        const store = createJsonStore({
            filePath: file,
            fs: faultyFs({ readFileSync: () => { throw thrown; } }),
        });
        assert.ok(store.loadError instanceof Error);
        assert.strictEqual(store.loadError.code, code);
        assert.strictEqual(store.corruptBackupPath, null);
        assert.deepStrictEqual(store.all(), {});

        // What the app does right after loading: "no config yet, so save the
        // defaults". Against a file that is merely locked, that write would
        // erase the wallet address.
        assert.strictEqual(store.set('config', { walletAddress: '' }), false);
        assert.deepStrictEqual(store.get('config'), { walletAddress: '' }, 'the running app still sees its value');
        assert.strictEqual(store.delete('config'), false);
        assert.strictEqual(store.has('config'), false);

        assert.deepStrictEqual(listDir(dir), ['config.json'], 'nothing renamed, no temp file');
        assert.strictEqual(readText(file), LEGACY_TEXT, 'the unread file is untouched');
    }

    assert.deepStrictEqual(
        createJsonStore({ filePath: file }).get('config'),
        LEGACY_CONFIG,
        'the next start reads it normally'
    );
}

// --- Writes that go wrong --------------------------------------------------

function flushesTheTempFileBeforeReplacingTheTarget(dir) {
    const file = path.join(dir, 'config.json');
    const spyOn = (steps, overrides) => faultyFs({
        writeFileSync: (target, text, options) => {
            steps.push(['write', target, options && options.flush]);
            return fs.writeFileSync(target, text, options);
        },
        renameSync: (from, to) => {
            steps.push(['rename', from, to]);
            return fs.renameSync(from, to);
        },
        ...overrides,
    });

    // Renaming first, or renaming data that is still only in the OS cache, is
    // how a power cut turns a save into an empty config.
    const atomicSteps = [];
    const store = createJsonStore({ filePath: file, fs: spyOn(atomicSteps, {}) });
    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    assert.deepStrictEqual(atomicSteps, [
        ['write', `${file}${TMP_SUFFIX}`, true],
        ['rename', `${file}${TMP_SUFFIX}`, file],
    ]);

    // The in-place fallback has no rename to make it safe, so it is flushed too.
    const directSteps = [];
    const lockedFs = spyOn(directSteps, { renameSync: () => { throw fsError('EXDEV'); } });
    assert.strictEqual(createJsonStore({ filePath: file, fs: lockedFs }).set('intensity', 1), true);
    assert.deepStrictEqual(directSteps, [
        ['write', `${file}${TMP_SUFFIX}`, true],
        ['write', file, true],
    ]);
}

function retriesRenameWhileTheTargetIsLocked(dir) {
    const file = path.join(dir, 'config.json');
    const renames = [];
    const flakyFs = faultyFs({
        renameSync: (from, to) => {
            renames.push([from, to]);
            if (renames.length <= 2) throw fsError('EPERM');
            return fs.renameSync(from, to);
        },
    });
    const store = createJsonStore({ filePath: file, fs: flakyFs, pause: () => {} });

    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    assert.deepStrictEqual(
        renames,
        Array(3).fill([`${file}${TMP_SUFFIX}`, file]),
        'two failures, then the retry that worked'
    );
    assert.deepStrictEqual(listDir(dir), ['config.json']);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG }));
}

// A lock by an antivirus scan lasts milliseconds. Four attempts in a row would
// all meet the same lock, so each further attempt comes after a wait.
function waitsBeforeEachFurtherRenameAttempt(dir) {
    const run = (name, renameSync) => {
        const events = [];
        const store = createJsonStore({
            filePath: path.join(dir, name),
            fs: faultyFs({ renameSync: (from, to) => { events.push('rename'); return renameSync(from, to, events); } }),
            pause: (ms) => events.push(ms),
        });
        assert.strictEqual(store.set('config', LEGACY_CONFIG), true, name);
        return events;
    };
    const lockedFor = (failures) => (from, to, events) => {
        if (events.filter((event) => event === 'rename').length <= failures) throw fsError('EBUSY');
        return fs.renameSync(from, to);
    };
    assert.deepStrictEqual(run('clears.json', lockedFor(2)), ['rename', 25, 'rename', 50, 'rename']);
    assert.deepStrictEqual(run('stays.json', lockedFor(Infinity)), ['rename', 25, 'rename', 50, 'rename', 75, 'rename'],
        'no wait after the last attempt');
    assert.deepStrictEqual(run('other.json', () => { throw fsError('EXDEV'); }), ['rename'],
        'what waiting cannot fix is not waited for');

    // Without a pause of its own the store really waits.
    let attempts = 0;
    const store = createJsonStore({
        filePath: path.join(dir, 'real.json'),
        fs: faultyFs({
            renameSync: (from, to) => {
                attempts += 1;
                if (attempts === 1) throw fsError('EPERM');
                return fs.renameSync(from, to);
            },
        }),
    });
    const startedAt = process.hrtime.bigint();
    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    const waitedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    assert.ok(waitedMs >= 20, `the second attempt came after ${waitedMs.toFixed(1)} ms`);

    // A pause that fails is one more reason a save can fail, and no more than that.
    const broken = createJsonStore({
        filePath: path.join(dir, 'broken.json'),
        fs: faultyFs({ renameSync: () => { throw fsError('EPERM'); } }),
        pause: () => { throw new Error('no clock'); },
    });
    assert.strictEqual(broken.set('config', LEGACY_CONFIG), false);
    assert.deepStrictEqual(broken.get('config'), LEGACY_CONFIG);
}

function fallsBackToWritingTheTargetDirectly(dir) {
    // [error code, rename attempts]: a lock may clear, so those are retried
    // three times; EXDEV cannot change between attempts.
    const scenarios = [['EPERM', 4], ['EBUSY', 4], ['EACCES', 4], ['EXDEV', 1]];
    for (const [code, expectedAttempts] of scenarios) {
        const file = path.join(dir, `${code}.json`);
        fs.writeFileSync(file, serialized({ config: LEGACY_CONFIG, padding: 'x'.repeat(500) }));
        let attempts = 0;
        const store = createJsonStore({
            filePath: file,
            fs: faultyFs({ renameSync: () => { attempts += 1; throw fsError(code); } }),
            pause: () => {},
        });

        assert.strictEqual(store.delete('padding'), true, `${code}: saved without rename`);
        assert.strictEqual(attempts, expectedAttempts, `${code}: rename attempts`);
        // The new content is shorter than the old one: none of it may remain.
        assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG }), `${code}: target rewritten`);
    }
    assert.deepStrictEqual(
        listDir(dir),
        ['EACCES.json', 'EBUSY.json', 'EPERM.json', 'EXDEV.json'],
        'no temp file is left'
    );
}

function keepsTheTargetOnOtherRenameErrors(dir) {
    const file = path.join(dir, 'config.json');
    const original = serialized({ config: LEGACY_CONFIG });
    fs.writeFileSync(file, original);
    let attempts = 0;
    const store = createJsonStore({
        filePath: file,
        fs: faultyFs({ renameSync: () => { attempts += 1; throw fsError('EIO'); } }),
    });

    assert.strictEqual(store.set('config', { walletAddress: 'changed' }), false);
    assert.strictEqual(attempts, 1, 'an error that is not a lock is not retried');
    assert.strictEqual(readText(file), original, 'the non-atomic fallback is not risked');
    assert.deepStrictEqual(listDir(dir), ['config.json'], 'no temp file is left');
    assert.deepStrictEqual(store.get('config'), { walletAddress: 'changed' });
}

function reportsWritesThatFail(dir) {
    const file = path.join(dir, 'config.json');
    const original = serialized({ config: LEGACY_CONFIG });
    fs.writeFileSync(file, original);

    const brokenDisks = {
        'disk full': faultyFs({ writeFileSync: () => { throw fsError('ENOSPC'); } }),
        'directory cannot be created': faultyFs({ mkdirSync: () => { throw fsError('EACCES'); } }),
        'target locked for rename and for writing': faultyFs({
            renameSync: () => { throw fsError('EBUSY'); },
            writeFileSync: (target, ...rest) => {
                if (target === file) throw fsError('EBUSY');
                return fs.writeFileSync(target, ...rest);
            },
        }),
    };
    for (const [name, brokenFs] of Object.entries(brokenDisks)) {
        const store = createJsonStore({ filePath: file, fs: brokenFs });
        assert.deepStrictEqual(store.get('config'), LEGACY_CONFIG, name);

        assert.strictEqual(store.set('intensity', 7), false, `${name}: set reports the failure`);
        assert.strictEqual(store.delete('config'), false, `${name}: delete reports the failure`);
        assert.strictEqual(store.get('intensity'), 7, `${name}: memory keeps the new value`);
        assert.strictEqual(store.has('config'), false, `${name}: memory applies the delete`);
        assert.strictEqual(readText(file), original, `${name}: the file is unchanged`);
        assert.deepStrictEqual(listDir(dir), ['config.json'], `${name}: no temp file is left`);
    }

    // No injection needed here: a file sits where the directory should be.
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'in the way');
    const stranded = createJsonStore({ filePath: path.join(blocker, 'config.json') });
    assert.strictEqual(stranded.set('config', LEGACY_CONFIG), false);
    assert.deepStrictEqual(stranded.get('config'), LEGACY_CONFIG);
    assert.strictEqual(readText(blocker), 'in the way');

    // A temp file that cannot be removed is clutter, not a failed save.
    const sticky = createJsonStore({
        filePath: path.join(dir, 'sticky.json'),
        fs: faultyFs({ unlinkSync: () => { throw fsError('EPERM'); } }),
    });
    assert.strictEqual(sticky.set('config', LEGACY_CONFIG), true);
}

function replacesAStaleTempFile(dir) {
    const file = path.join(dir, 'config.json');
    // Left behind by an earlier process that died mid-save and whose pid this
    // process happens to have been given.
    fs.writeFileSync(`${file}${TMP_SUFFIX}`, 'half-written garbage');
    const store = createJsonStore({ filePath: file });

    assert.strictEqual(store.loadError, null, 'a temp file is not mistaken for the config');
    assert.deepStrictEqual(store.all(), {});
    assert.strictEqual(store.set('config', LEGACY_CONFIG), true);
    assert.deepStrictEqual(listDir(dir), ['config.json']);
    assert.strictEqual(readText(file), serialized({ config: LEGACY_CONFIG }));
}

// --- Options ---------------------------------------------------------------

function rejectsAMissingFilePathOption() {
    for (const options of [undefined, null, 'config.json', {}, { filePath: '' }, { filePath: 42 }]) {
        assert.throws(() => createJsonStore(options), TypeError);
    }
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    startsEmptyWithoutAFile, roundTripsAcrossInstances, readsTheLegacyElectronStoreFile,
    writesTabIndentedJsonWithATrailingNewline, toleratesAByteOrderMarkAndCrlf, createsMissingDirectories,
    preservesUnknownTopLevelKeys, deletesKeys,
    isolatesCallersFromStoredState, keepsMemoryIdenticalToDisk, storesFalsyAndUnicodeValues,
    handlesLargeValues, rejectsValuesThatCannotBeStored,
    rejectsInvalidKeys, ignoresInheritedPropertyNames,
    quarantinesCorruptJson, quarantinesRootsThatAreNotObjects,
    neverWritesOverACorruptFileItCouldNotMoveAside, neverWritesOverAFileItCouldNotRead,
    flushesTheTempFileBeforeReplacingTheTarget, retriesRenameWhileTheTargetIsLocked, waitsBeforeEachFurtherRenameAttempt,
    fallsBackToWritingTheTargetDirectly, keepsTheTargetOnOtherRenameErrors, reportsWritesThatFail,
    replacesAStaleTempFile,
    rejectsAMissingFilePathOption,
];

/**
 * Runs every json-store case, each in a temp directory of its own.
 * @throws {assert.AssertionError} from the first case that fails
 */
module.exports = function run() {
    for (const testCase of CASES) {
        // A fresh directory per case keeps them independent of each other.
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-store-'));
        try {
            testCase(dir);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
    }

    process.stdout.write(`  json-store: ${CASES.length} cases passed (legacy file, atomic save, corrupt or locked files, keys)\n`);
};
