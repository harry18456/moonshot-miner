// Rotating JSON Lines log for the events worth keeping after the app is gone:
// shares the pool accepted or rejected, connection errors, crashes. They are
// rare (a few per hour at most), so every line is appended synchronously and is
// on disk before a crash can take the process down.
//
// Two rules shape everything below:
// - A log call NEVER throws. Losing one line is acceptable; turning a full disk
//   or an odd argument into an app crash is not.
// - No electron in here. The caller passes the directory in, so the module runs
//   (and is unit-tested) in plain Node.

const path = require('path');
const util = require('util');
const defaultFs = require('fs');

const DEFAULT_FILE_NAME = 'moonshot.log';
const DEFAULT_MAX_BYTES = 1048576;
const DEFAULT_MAX_FILES = 3;

// Limits that keep a single record small enough to store and to read.
const MAX_DEPTH = 4;
const MAX_STRING_CHARS = 2000;
const MAX_STACK_CHARS = 2000;
const MAX_HEX_CHARS = 256;

const TRUNCATED_SUFFIX = '...[truncated]';
const DEPTH_MARKER = '[depth]';
const CIRCULAR_MARKER = '[circular]';
const UNREADABLE_MARKER = '[unreadable]';
const INVALID_EVENT = '[invalid event]';

// The record's own keys: a field with one of these names would forge them.
const RESERVED_KEYS = new Set(['ts', 'level', 'event']);

// Characters a text viewer acts on instead of showing them: the control
// characters JSON leaves as they are (DEL and the C1 range), line and
// paragraph separators, and the invisible format characters (direction
// overrides, zero width...). In a record each is spelled out as \uXXXX.
const ACTED_ON_RE = /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu;

// One character as JSON escapes: two of them for a character outside the
// basic plane. A JSON parser turns them back into the character.
function spellOut(char) {
    return Array.from(
        { length: char.length },
        (_unused, index) => `\\u${char.charCodeAt(index).toString(16).padStart(4, '0')}`
    ).join('');
}

function truncateString(text) {
    return text.length > MAX_STRING_CHARS
        ? text.slice(0, MAX_STRING_CHARS) + TRUNCATED_SUFFIX
        : text;
}

function bytesToHex(bytes) {
    const length = Math.min(bytes.byteLength, MAX_HEX_CHARS / 2);
    // A view on the same memory, so a large buffer is never copied just to
    // log its first bytes.
    return Buffer.from(bytes.buffer, bytes.byteOffset, length).toString('hex');
}

// Errors created in another realm (a vm context) fail `instanceof Error`.
function isError(value) {
    return util.types.isNativeError(value) || value instanceof Error;
}

// Custom errors can carry anything in name/message/stack, including getters
// that throw, so each one is read defensively and always ends up as text.
function readText(source, key) {
    try {
        const value = source[key];
        if (typeof value === 'string') return value;
        return value === undefined || value === null ? '' : String(value);
    } catch (_err) {
        return '';
    }
}

function describeError(err) {
    return {
        name: truncateString(readText(err, 'name')),
        message: truncateString(readText(err, 'message')),
        stack: readText(err, 'stack').slice(0, MAX_STACK_CHARS),
    };
}

// One bad property (a getter that throws, a revoked proxy) must cost only that
// property, not the whole record.
function sanitizeChild(read, depth, ancestors) {
    try {
        return sanitizeValue(read(), depth, ancestors);
    } catch (_err) {
        return UNREADABLE_MARKER;
    }
}

function sanitizeArray(list, depth, ancestors) {
    return Array.from(list, (_item, index) => sanitizeChild(() => list[index], depth + 1, ancestors));
}

function sanitizeRecord(source, keys, depth, ancestors) {
    // fromEntries defines own properties, so a "__proto__" key stays plain data.
    return Object.fromEntries(
        keys.map((key) => [key, sanitizeChild(() => source[key], depth + 1, ancestors)])
    );
}

// `depth` is the nesting level of `value` itself: 1 for a field value. Bytes,
// errors and dates become short leaves and are converted at any depth; only
// arrays and objects, which could nest without end, are cut off.
function sanitizeObject(value, depth, ancestors) {
    if (util.types.isUint8Array(value)) return bytesToHex(value);
    if (isError(value)) return describeError(value);
    if (util.types.isDate(value)) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    // Only the chain of parents counts: the same object in two sibling fields
    // is repetition, not a cycle.
    if (ancestors.includes(value)) return CIRCULAR_MARKER;
    if (depth > MAX_DEPTH) return DEPTH_MARKER;
    const lineage = [...ancestors, value];
    return Array.isArray(value)
        ? sanitizeArray(value, depth, lineage)
        : sanitizeRecord(value, Object.keys(value), depth, lineage);
}

function sanitizeValue(value, depth, ancestors) {
    switch (typeof value) {
        case 'string':
            return truncateString(value);
        case 'bigint':
            return value.toString();
        case 'number':
        case 'boolean':
            return value;
        case 'object':
            return value === null ? null : sanitizeObject(value, depth, ancestors);
        default:
            // undefined, function, symbol. JSON.stringify leaves an undefined
            // property out and writes null in an array, where dropping the
            // element would shift every index after it.
            return undefined;
    }
}

function isPlainObject(value) {
    if (typeof value !== 'object' || value === null) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function sanitizeFields(fields) {
    if (fields === undefined || fields === null) return {};
    if (!isPlainObject(fields)) {
        // Something other than { key: value } was passed - most often the
        // error itself. Keep it under a name rather than lose it.
        const key = isError(fields) ? 'error' : 'value';
        return sanitizeRecord({ [key]: fields }, [key], 0, []);
    }
    const keys = Object.keys(fields).filter((key) => !RESERVED_KEYS.has(key));
    return sanitizeRecord(fields, keys, 0, [fields]);
}

function serializeFields(fields) {
    try {
        return JSON.stringify(sanitizeFields(fields));
    } catch (_err) {
        // The event itself is still worth a line when its fields are not.
        return JSON.stringify({ fields: UNREADABLE_MARKER });
    }
}

function normalizeEvent(event) {
    if (typeof event === 'string') return truncateString(event);
    try {
        return truncateString(String(event));
    } catch (_err) {
        return INVALID_EVENT; // e.g. an object without a usable toString
    }
}

function readTimestamp(now) {
    try {
        const ts = now().toISOString();
        if (typeof ts === 'string') return ts;
    } catch (_err) {
        // A broken injected clock must not cost the record its timestamp.
    }
    return new Date().toISOString();
}

function formatLine(ts, level, event, fields) {
    const head = JSON.stringify({ ts, level, event: normalizeEvent(event) });
    const tail = serializeFields(fields);
    // Joined as text instead of spread into one object: JS enumerates
    // integer-like keys first, so a field named "0" would jump ahead of ts.
    const line = tail === '{}' ? head : `${head.slice(0, -1)},${tail.slice(1)}`;
    // Outside its strings a JSON text is plain ASCII, so only the inside of a
    // string can change here, and an escape is as valid there as the character.
    return line.replace(ACTED_ON_RE, spellOut);
}

function resolveMaxBytes(value) {
    return typeof value === 'number' && value > 0 ? value : DEFAULT_MAX_BYTES;
}

function resolveMaxFiles(value) {
    return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : DEFAULT_MAX_FILES;
}

// The second file, for events that must outlive a flood of routine ones. Its
// name is a name in the log folder: a path in it cannot point somewhere else.
// Without a usable description there is no second file.
function resolveCopy(given, dir, mainPath) {
    if (given === null || typeof given !== 'object' || Array.isArray(given)) return null;
    if (typeof given.fileName !== 'string' || !Array.isArray(given.events)) return null;
    const name = path.basename(given.fileName);
    const events = new Set(given.events.filter((event) => typeof event === 'string' && event !== ''));
    if (name === '' || name === '.' || name === '..') return null;
    const filePath = path.join(dir, name);
    // The main file under another spelling would get every chosen line twice.
    return filePath.toLowerCase() === mainPath.toLowerCase() ? null : { filePath, events };
}

// A missing directory is a programming error and fails loudly at start-up;
// every optional setting quietly falls back to its default instead.
function resolveOptions(options) {
    const given = options !== null && typeof options === 'object' ? options : {};
    if (typeof given.dir !== 'string' || given.dir === '') {
        throw new TypeError('createLogger: options.dir must be a non-empty string');
    }
    const dir = path.resolve(given.dir);
    const hasFileName = typeof given.fileName === 'string' && given.fileName !== '';
    const filePath = path.join(dir, hasFileName ? given.fileName : DEFAULT_FILE_NAME);
    return {
        dir,
        filePath,
        copy: resolveCopy(given.copy, dir, filePath),
        maxBytes: resolveMaxBytes(given.maxBytes),
        maxFiles: resolveMaxFiles(given.maxFiles),
        now: typeof given.now === 'function' ? given.now : () => new Date(),
        fs: given.fs !== null && typeof given.fs === 'object' ? given.fs : defaultFs,
        mirror: typeof given.mirror === 'function' ? given.mirror : null,
    };
}

function statSize(fs, filePath) {
    try {
        return fs.statSync(filePath).size;
    } catch (_err) {
        return 0; // no file yet; any other problem resurfaces on append
    }
}

// True when `from` no longer occupies its name: it moved (replacing `to`) or
// was never there.
function vacate(fs, from, to) {
    try {
        fs.renameSync(from, to);
        return true;
    } catch (err) {
        return Boolean(err) && err.code === 'ENOENT';
    }
}

// Makes room for a fresh current file. Best effort: when it does not work the
// caller appends to whatever file is still there and tries again next time.
function rotate(fs, filePath, maxFiles) {
    try {
        if (maxFiles === 1) {
            fs.truncateSync(filePath, 0);
            return;
        }
        // Oldest first. Moving a file onto the next name is what discards the
        // oldest archive, and a name is only reused once its previous occupant
        // has moved on - so a rotation blocked by a locked file stops without
        // overwriting anything and can simply be repeated.
        for (let index = maxFiles - 1; index > 1; index--) {
            if (!vacate(fs, `${filePath}.${index - 1}`, `${filePath}.${index}`)) return;
        }
        vacate(fs, filePath, `${filePath}.1`);
    } catch (_err) {
        // A file that cannot be truncated right now keeps growing meanwhile.
    }
}

// Returns the function that puts one line on disk, rotating first when needed.
// It swallows every file system error: the line is skipped and the next call
// starts from scratch (directory, size, rotation).
function createWriter({ fs, dir, filePath, maxBytes, maxFiles }) {
    // Bytes in the current file; null means "ask the disk before trusting it".
    let size = null;

    return (line) => {
        const data = `${line}\n`;
        const bytes = Buffer.byteLength(data);
        try {
            // mkdirSync returns a path only when it had to create something;
            // the file whose size we remember went away with the directory.
            if (fs.mkdirSync(dir, { recursive: true }) !== undefined) size = null;
            if (size === null) size = statSize(fs, filePath);
            if (size > 0 && size + bytes > maxBytes) {
                rotate(fs, filePath, maxFiles);
                // Not assumed to be 0: a locked file is still there.
                size = statSize(fs, filePath);
            }
            fs.appendFileSync(filePath, data);
            size += bytes;
        } catch (_err) {
            // All, part or none of the line may have reached the disk.
            size = null;
        }
    };
}

/**
 * Creates a logger that appends one JSON object per line to a size-rotated
 * file: `{"ts":...,"level":...,"event":...,<fields>}`. Log calls never throw;
 * a write that fails is skipped and the next call tries again, re-creating the
 * directory if it has gone.
 *
 * Field values are made JSON-safe first: Error -> { name, message, stack },
 * bigint -> decimal string, Buffer/Uint8Array -> hex (first 256 characters),
 * Date -> ISO string, strings over 2000 characters are cut and marked
 * '...[truncated]', functions/symbols/undefined are dropped (null inside an
 * array), cycles become '[circular]', objects and arrays nested more than 4
 * levels deep become '[depth]' and a property that throws when read becomes
 * '[unreadable]'. Characters a viewer would act on instead of showing (line
 * separators, direction overrides, zero-width characters) are written as
 * \uXXXX escapes. Fields named ts, level or event are dropped. A `fields`
 * argument that is not a plain object is logged as `value` (an Error as
 * `error`); a non-string event is converted with String().
 *
 * Rotation (maxFiles 3): moonshot.log -> moonshot.log.1 -> moonshot.log.2.
 * With maxFiles 1 the single file is truncated instead.
 *
 * With `copy`, the lines of the events it names are written to a second file
 * in the same directory as well: the same lines, rotated by that file's own
 * size, and written whatever happens to the main file.
 *
 * @param {object} options
 * @param {string} options.dir directory for the log files; created recursively on the first write
 * @param {string} [options.fileName] default 'moonshot.log'
 * @param {number} [options.maxBytes] rotate before the current file would exceed this; default 1048576
 * @param {number} [options.maxFiles] files kept including the current one; default 3, minimum 1
 * @param {() => Date} [options.now] clock; default `() => new Date()`
 * @param {object} [options.fs] fs implementation; default `require('fs')` (tests inject a failing one)
 * @param {(line: string) => void} [options.mirror] also receives every formatted line, without the newline
 * @param {{ fileName: string, events: string[] }} [options.copy] a second file for the events named
 * @returns {{
 *   info: (event: string, fields?: object) => void,
 *   warn: (event: string, fields?: object) => void,
 *   error: (event: string, fields?: object) => void,
 *   dir: string,
 *   filePath: string
 * }} `dir` and `filePath` are resolved absolute paths
 * @throws {TypeError} when options.dir is not a non-empty string
 */
function createLogger(options) {
    const settings = resolveOptions(options);
    const { copy } = settings;
    const append = createWriter(settings);
    const appendCopy = copy === null ? null : createWriter({ ...settings, filePath: copy.filePath });

    const log = (level, event, fields) => {
        try {
            const name = normalizeEvent(event);
            const line = formatLine(readTimestamp(settings.now), level, name, fields);
            append(line);
            if (appendCopy !== null && copy.events.has(name)) appendCopy(line);
            // Last, so a mirror that throws cannot cost the line its place on disk.
            if (settings.mirror !== null) settings.mirror(line);
        } catch (_err) {
            // Nothing may escape a log call: not a throwing mirror (a console
            // or UI hook) and not a mistake in the code above.
        }
    };

    return {
        info: (event, fields) => log('info', event, fields),
        warn: (event, fields) => log('warn', event, fields),
        error: (event, fields) => log('error', event, fields),
        dir: settings.dir,
        filePath: settings.filePath,
    };
}

module.exports = { createLogger };
