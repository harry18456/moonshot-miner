// Small atomic key-value JSON file; replaces the electron-store dependency.
// It reads the file electron-store already wrote for existing users (a JSON
// object whose "config" key holds the settings) and keeps writing the same
// shape, so nothing has to be migrated.
//
// That file holds the user's wallet address, so one rule runs through all of
// it: when in doubt, leave what is on disk alone.
// - A save goes to a temp file that is then renamed over the target, so a
//   crash mid-save leaves the old content or the new, never half of each.
// - A file that cannot be parsed is moved aside, not deleted.
// - A file that could be neither read nor moved aside is never written to
//   (see loadFile).
// - After construction nothing throws: a failed save returns false and the
//   value stays available in memory, so the running app keeps working.
//
// No electron in here. The caller passes the path in, so the module runs (and
// is unit-tested) in plain Node.

const path = require('path');
const defaultFs = require('fs');

const BYTE_ORDER_MARK = '\uFEFF';
// Tabs are what electron-store wrote; keeping them leaves an upgraded file
// unchanged apart from the values that really changed.
const INDENT = '\t';

// Windows refuses to replace a file that another process (antivirus, backup,
// an editor) holds open. Such locks last milliseconds, hence a few more
// attempts, each after a longer wait: 25, 50 and 75 ms.
const RENAME_RETRIES = 3;
const RENAME_WAIT_MS = 25;
const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
// Rename errors after which writing into the target in place can still work.
// EXDEV is the one electron-store itself had to work around on Windows.
const DIRECT_WRITE_CODES = new Set([...LOCK_CODES, 'EXDEV']);

// Names that lead to Object.prototype rather than to stored data.
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// flush: the bytes have to be on the disk before the rename makes them the
// config, or a power cut could leave a correctly named file full of zeros.
const WRITE_OPTIONS = Object.freeze({ encoding: 'utf8', flush: true });

// Blocks the thread. Saves are rare (a setting, a share, a moved window), and
// this wait only happens while something else holds the file.
function blockFor(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isValidKey(key) {
    return typeof key === 'string' && key !== '' && !FORBIDDEN_KEYS.has(key);
}

function errorCode(thrown) {
    return thrown !== null && typeof thrown === 'object' ? thrown.code : undefined;
}

// `loadError` is documented as an Error, but fs doubles (and the odd native
// binding) throw plain objects. The code is what callers branch on; keep it.
function toError(thrown) {
    if (thrown instanceof Error) return thrown;
    const code = errorCode(thrown);
    if (typeof code !== 'string') return new Error('The settings file could not be loaded');
    return Object.assign(new Error(`The settings file could not be loaded (${code})`), { code });
}

function describeRoot(root) {
    if (root === null) return 'null';
    return Array.isArray(root) ? 'an array' : `a ${typeof root}`;
}

function parseRoot(text) {
    // Editors on Windows like to add a byte order mark; JSON.parse rejects it.
    const json = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
    const root = JSON.parse(json);
    if (root === null || typeof root !== 'object' || Array.isArray(root)) {
        throw new TypeError(`Expected a JSON object at the top level but found ${describeRoot(root)}`);
    }
    return root;
}

// Moves an unparsable file aside so that the next save cannot destroy what may
// be the only copy of the wallet address. Returns the new path, or null when
// the file could not be moved (it then stays where it is, see loadFile).
function quarantine(fs, filePath) {
    const backupPath = `${filePath}.corrupt-${Date.now()}`;
    try {
        fs.renameSync(filePath, backupPath);
        return backupPath;
    } catch (_err) {
        return null;
    }
}

function loadFile(fs, filePath) {
    const empty = { data: {}, loadError: null, corruptBackupPath: null, writable: true };
    let text;
    try {
        text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
        if (errorCode(err) === 'ENOENT') return empty;
        // Unreadable is not the same as broken: a file locked by antivirus or
        // with odd permissions is most likely intact. We have not seen what is
        // in it, so this store must never save over it - the first thing an
        // app does with an empty store is write its defaults.
        return { ...empty, loadError: toError(err), writable: false };
    }
    try {
        return { ...empty, data: parseRoot(text) };
    } catch (err) {
        const corruptBackupPath = quarantine(fs, filePath);
        // Broken and still in place: the same rule, for the same reason. A
        // person may yet repair by hand what a save would wipe out.
        return { ...empty, loadError: toError(err), corruptBackupPath, writable: corruptBackupPath !== null };
    }
}

// What is kept in memory is exactly what a restart would read back: the value
// after a trip through JSON. structuredClone comes first because it rejects
// the functions and symbols that JSON.stringify would silently drop; JSON then
// rejects the BigInts and cycles that structuredClone accepts.
function toJsonCopy(value) {
    try {
        return { storable: true, value: JSON.parse(JSON.stringify(structuredClone(value))) };
    } catch (_err) {
        return { storable: false, value: undefined };
    }
}

// 'renamed': the temp file is now the target.
// 'blocked': rename cannot replace the target, writing into it may still work.
// 'failed':  anything else; the target is best left alone.
function renameOverTarget({ fs, pause }, tmpPath, filePath) {
    let code;
    for (let attempt = 0; attempt <= RENAME_RETRIES; attempt++) {
        // Without a wait every attempt would meet the very same lock.
        if (attempt > 0) pause(RENAME_WAIT_MS * attempt);
        try {
            fs.renameSync(tmpPath, filePath);
            return 'renamed';
        } catch (err) {
            code = errorCode(err);
            if (!LOCK_CODES.has(code)) break; // trying again cannot fix anything else
        }
    }
    return DIRECT_WRITE_CODES.has(code) ? 'blocked' : 'failed';
}

function removeQuietly(fs, target) {
    try {
        fs.unlinkSync(target);
    } catch (_err) {
        // Already renamed away, or still locked: clutter at worst, and not a
        // reason to report a save as failed.
    }
}

// Never throws. Returns true when the target holds the new content.
function saveThroughTempFile(io, filePath, tmpPath, data) {
    const { fs } = io;
    try {
        const text = `${JSON.stringify(data, null, INDENT)}\n`;
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        // If this write fails (disk full, no permission) the target has not
        // been touched and still holds the previous settings.
        fs.writeFileSync(tmpPath, text, WRITE_OPTIONS);
        const outcome = renameOverTarget(io, tmpPath, filePath);
        // Not atomic, so only taken when the atomic route is known to be shut
        // and the temp file has proven the content fits on the disk.
        if (outcome === 'blocked') fs.writeFileSync(filePath, text, WRITE_OPTIONS);
        return outcome !== 'failed';
    } catch (_err) {
        return false;
    }
}

// Makes `data` the whole content of the file. Returns true when it got there.
function writeFile(io, filePath, data) {
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    const saved = saveThroughTempFile(io, filePath, tmpPath, data);
    // Saved or not, the temp file has served its purpose.
    removeQuietly(io.fs, tmpPath);
    return saved;
}

// A missing path is a programming error and fails loudly at start-up.
function resolveOptions(options) {
    const given = options !== null && typeof options === 'object' ? options : {};
    if (typeof given.filePath !== 'string' || given.filePath === '') {
        throw new TypeError('createJsonStore: options.filePath must be a non-empty string');
    }
    return {
        filePath: path.resolve(given.filePath),
        fs: given.fs !== null && typeof given.fs === 'object' ? given.fs : defaultFs,
        pause: typeof given.pause === 'function' ? given.pause : blockFor,
    };
}

/**
 * Opens (and synchronously loads) a JSON file as a small key-value store.
 *
 * Loading:
 * - no file: empty store, `loadError` null. A leading byte order mark is fine.
 * - not valid JSON, or the top level is not an object: empty store,
 *   `loadError` set, and the file is renamed to `<filePath>.corrupt-<ms>`;
 *   `corruptBackupPath` holds that name when the rename worked.
 * - exists but cannot be read (EACCES, EBUSY, ...): empty store, `loadError`
 *   set, nothing renamed.
 *
 * A file that was neither read nor moved aside (unreadable, or broken while the
 * rename failed) may be the only copy of the settings, so this instance never
 * writes to it: `set` and `delete` still update memory but return false.
 * Create a new store to try again.
 *
 * Saving happens on every `set`/`delete`: the whole object goes to
 * `<filePath>.<pid>.tmp` (tab-indented, trailing newline, flushed to disk) and
 * is renamed over the target. A rename refused with EPERM/EBUSY/EACCES is
 * retried 3 times, after waits of 25, 50 and 75 ms; after that, and for EXDEV,
 * the target is written in place.
 * Top-level keys this code does not know about are preserved.
 *
 * Keys must be non-empty strings other than `__proto__`, `constructor` and
 * `prototype`. Values are stored as JSON would hold them (a Date becomes a
 * string, an undefined property disappears); a value JSON cannot represent
 * (function, symbol, BigInt, cycle) is refused.
 *
 * @param {object} options
 * @param {string} options.filePath absolute path of the JSON file
 * @param {object} [options.fs] fs implementation; default `require('fs')`
 * @param {(ms: number) => void} [options.pause] waits between rename attempts;
 *   the default blocks the thread
 * @returns {{
 *   get: (key: string) => any,
 *   set: (key: string, value: any) => boolean,
 *   has: (key: string) => boolean,
 *   delete: (key: string) => boolean,
 *   all: () => object,
 *   filePath: string,
 *   loadError: Error | null,
 *   corruptBackupPath: string | null
 * }} `get`/`all` return deep copies; `set`/`delete` return true when the
 *   change reached the disk; `set(key, undefined)` deletes the key
 * @throws {TypeError} when options.filePath is not a non-empty string
 */
function createJsonStore(options) {
    const { fs, filePath, pause } = resolveOptions(options);
    const loaded = loadFile(fs, filePath);
    // Replaced, never modified in place: every change builds a new object.
    let data = loaded.data;

    const persist = () => loaded.writable && writeFile({ fs, pause }, filePath, data);

    const has = (key) => isValidKey(key) && Object.hasOwn(data, key);

    const remove = (key) => {
        if (!isValidKey(key)) return false;
        const { [key]: _removed, ...rest } = data;
        data = rest;
        return persist();
    };

    const set = (key, value) => {
        if (!isValidKey(key)) return false;
        if (value === undefined) return remove(key);
        const copy = toJsonCopy(value);
        if (!copy.storable) return false;
        data = { ...data, [key]: copy.value };
        return persist();
    };

    return {
        get: (key) => (has(key) ? structuredClone(data[key]) : undefined),
        set,
        has,
        delete: remove,
        all: () => structuredClone(data),
        filePath,
        loadError: loaded.loadError,
        corruptBackupPath: loaded.corruptBackupPath,
    };
}

module.exports = { createJsonStore };
