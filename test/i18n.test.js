const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
    DEFAULT_LOCALE,
    CATALOGS,
    resolveLocale,
    createTranslator,
    uiStrings,
    formatHashrate,
    formatDuration,
    formatWait,
    formatRejection,
    formatTime,
    formatDifficulty,
} = require('../lib/i18n');

const ROOT = path.join(__dirname, '..');

function placeholders(text) {
    return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
}

// A key that exists in one language only would show raw English (or the key
// itself) to the other half of the users.
function testCatalogsMatch() {
    const english = Object.keys(CATALOGS.en).sort();
    assert.deepStrictEqual(Object.keys(CATALOGS['zh-TW']).sort(), english);
    for (const key of english) {
        // What stands between two sentences is spacing, not words: one space
        // in English, nothing in Chinese.
        if (key === 'text.gap') {
            assert.deepStrictEqual([CATALOGS.en[key], CATALOGS['zh-TW'][key]], [' ', '']);
            continue;
        }
        assert.ok(CATALOGS.en[key].trim() !== '' || key === 'error.UNKNOWN', `${key} is empty in en`);
        assert.ok(CATALOGS['zh-TW'][key].trim() !== '', `${key} is empty in zh-TW`);
        // Same placeholders on both sides, or a value would silently vanish.
        assert.deepStrictEqual(placeholders(CATALOGS['zh-TW'][key]), placeholders(CATALOGS.en[key]), key);
    }
}

// The page names its texts with data-i18n attributes and renderer.js asks for
// a few more by key. A typo in either place must fail here, not in front of a user.
function testEveryKeyThePageUsesExists() {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const renderer = fs.readFileSync(path.join(ROOT, 'renderer.js'), 'utf8');
    const used = [
        ...[...html.matchAll(/data-i18n(?:-label|-placeholder)?="([^"]+)"/g)].map((match) => match[1]),
        ...[...renderer.matchAll(/\btext\('([^']+)'/g)].map((match) => match[1]),
    ];
    assert.ok(used.length >= 15, 'expected to find the keys used by the page');
    const strings = uiStrings('en');
    for (const key of used) {
        assert.ok(Object.hasOwn(strings, key), `the page uses "${key}", which uiStrings() does not provide`);
    }
}

function testResolveLocale() {
    assert.strictEqual(DEFAULT_LOCALE, 'en');
    assert.strictEqual(resolveLocale('en', 'zh-TW'), 'en');
    assert.strictEqual(resolveLocale('zh-TW', 'en-US'), 'zh-TW');
    assert.strictEqual(resolveLocale('auto', 'zh-TW'), 'zh-TW');
    // Any Chinese system gets the Chinese text: closer than English.
    assert.strictEqual(resolveLocale('auto', 'zh-CN'), 'zh-TW');
    assert.strictEqual(resolveLocale('auto', 'zh'), 'zh-TW');
    assert.strictEqual(resolveLocale('auto', 'ZH-HK'), 'zh-TW');
    assert.strictEqual(resolveLocale('auto', 'en-US'), 'en');
    assert.strictEqual(resolveLocale('auto', 'ja'), 'en');
    // 'zhx' is not Chinese; the match must stop at the language tag boundary.
    assert.strictEqual(resolveLocale('auto', 'zhx-ZZ'), 'en');
    assert.strictEqual(resolveLocale(undefined, undefined), 'en');
    assert.strictEqual(resolveLocale('fr', 'fr-FR'), 'en');
    // Names inherited from Object.prototype are not languages.
    assert.strictEqual(resolveLocale('constructor', 'en-US'), 'en');
    assert.strictEqual(resolveLocale('__proto__', 'zh-TW'), 'zh-TW');
}

function testTranslator() {
    const en = createTranslator('en');
    const zh = createTranslator('zh-TW');
    assert.strictEqual(en('status.MINING'), 'Mining');
    assert.strictEqual(zh('status.MINING'), '挖礦中');
    assert.strictEqual(en('detail.reconnecting', { seconds: 5 }), 'Connection lost. Trying again in 5 s.');
    assert.strictEqual(zh('detail.reconnecting', { seconds: 5 }), '連線中斷，5 秒後重試。');
    // A missing value stays visible as a placeholder instead of 'undefined'.
    assert.strictEqual(en('detail.reconnecting', {}), 'Connection lost. Trying again in {seconds} s.');
    assert.strictEqual(en('detail.reconnecting', { seconds: null }), 'Connection lost. Trying again in {seconds} s.');
    assert.strictEqual(en('detail.reconnecting'), 'Connection lost. Trying again in {seconds} s.');
    assert.strictEqual(en('share.counts', { accepted: 0, rejected: 0 }), 'Accepted 0 · Rejected 0');
    // An unknown key comes back unchanged, so callers can detect it.
    assert.strictEqual(en('no.such.key'), 'no.such.key');
    assert.strictEqual(zh('no.such.key', { a: 1 }), 'no.such.key');
    assert.strictEqual(en('toString'), 'toString');
    // An unknown language behaves like English.
    assert.strictEqual(createTranslator('fr')('status.IDLE'), 'Idle');
    assert.strictEqual(createTranslator('__proto__')('status.IDLE'), 'Idle');
    // Text inserted into a template is not scanned for placeholders again.
    assert.strictEqual(en('detail.notice', { message: '{message} {seconds}' }), 'Pool message: {message} {seconds}');
}

function testUiStrings() {
    const en = uiStrings('en');
    const zh = uiStrings('zh-TW');
    assert.deepStrictEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    assert.ok(Object.keys(en).every((key) => key.startsWith('ui.')));
    assert.strictEqual(en['ui.start'], 'Start mining');
    assert.strictEqual(zh['ui.start'], '開始挖礦');
    assert.strictEqual(en['status.MINING'], undefined);
}

function testFormatHashrate() {
    assert.strictEqual(formatHashrate(0), '0 H/s');
    assert.strictEqual(formatHashrate(950), '950 H/s');
    assert.strictEqual(formatHashrate(999.4), '999 H/s');
    // Rounded before the unit is chosen: never '1000 H/s' or '1000.0 kH/s'.
    assert.strictEqual(formatHashrate(999.6), '1.0 kH/s');
    assert.strictEqual(formatHashrate(27100), '27.1 kH/s');
    assert.strictEqual(formatHashrate(999949), '999.9 kH/s');
    assert.strictEqual(formatHashrate(999950), '1.00 MH/s');
    assert.strictEqual(formatHashrate(1250000), '1.25 MH/s');
    for (const bad of [-5, NaN, Infinity, undefined, null, '300']) {
        assert.strictEqual(formatHashrate(bad), '0 H/s');
    }
}

function testFormatDuration() {
    const en = createTranslator('en');
    const zh = createTranslator('zh-TW');
    assert.strictEqual(formatDuration(45, en), '45 seconds');
    assert.strictEqual(formatDuration(1, en), '1 second');
    // Below one second still reads as one second, not '0.2 seconds'.
    assert.strictEqual(formatDuration(0.2, en), '1 second');
    assert.strictEqual(formatDuration(89, en), '89 seconds');
    assert.strictEqual(formatDuration(90, en), '1.5 minutes');
    assert.strictEqual(formatDuration(12 * 60, en), '12 minutes');
    assert.strictEqual(formatDuration(90 * 60, en), '1.5 hours');
    assert.strictEqual(formatDuration(24 * 3600, en), '24 hours');
    assert.strictEqual(formatDuration(36 * 3600, en), '1.5 days');
    // Difficulty 1 at 10,000 H/s: the figure the status line shows most often.
    assert.strictEqual(formatDuration(2 ** 32 / 10000, en), '5 days');
    assert.strictEqual(formatDuration(729 * 86400, en), '729 days');
    assert.strictEqual(formatDuration(730 * 86400, en), '2 years');
    assert.strictEqual(formatDuration(365 * 86400 * 31710, en), '31,710 years');
    assert.strictEqual(formatDuration(45, zh), '45 秒');
    assert.strictEqual(formatDuration(2 ** 32 / 10000, zh), '5 天');
    for (const bad of [0, -1, NaN, Infinity, undefined, null]) {
        assert.strictEqual(formatDuration(bad, en), '');
    }
}

// A countdown: rounded up, so the text never says less than is left.
function testFormatWait() {
    const en = createTranslator('en');
    const zh = createTranslator('zh-TW');
    const rows = [
        [1, '1 s'], [0.2, '1 s'], [4.01, '5 s'], [5, '5 s'], [60, '60 s'], [90, '90 s'],
        // From a minute and a half on, whole minutes are exact enough.
        [90.5, '2 minutes'], [91, '2 minutes'], [120, '2 minutes'], [121, '3 minutes'], [300, '5 minutes'],
        [1740.5, '30 minutes'], [1800, '30 minutes'], [86400, '1,440 minutes'],
    ];
    for (const [seconds, text] of rows) assert.strictEqual(formatWait(seconds, en), text, String(seconds));
    assert.strictEqual(formatWait(5, zh), '5 秒');
    assert.strictEqual(formatWait(300, zh), '5 分鐘');
    // Due, overdue or not known: a moment away, never '0 s' or 'NaN s'.
    for (const bad of [0, -1, -3600, NaN, Infinity, undefined, null, '5']) assert.strictEqual(formatWait(bad, en), '1 s', String(bad));
}

// Why a pool refused a share, by the pool's code and in this app's words.
function testFormatRejection() {
    const en = createTranslator('en');
    const zh = createTranslator('zh-TW');
    const known = {
        21: ['the work was out of date', '工作已過期'],
        22: ['it was sent twice', '重複送出'],
        23: ['it was below the pool\'s difficulty', '未達礦池要求的難度'],
        24: ['the miner was not signed in', '礦工尚未登入'],
        25: ['the miner was not signed in', '礦工尚未登入'],
    };
    for (const [code, [english, chinese]] of Object.entries(known)) {
        assert.deepStrictEqual([formatRejection(Number(code), en), formatRejection(Number(code), zh)], [english, chinese], code);
    }
    // Every other code, and whatever is not a code, gets the same words.
    for (const code of [20, 26, 0, -21, 21.5, '21', null, undefined, NaN, {}, [21], 'other', 'constructor']) {
        assert.strictEqual(formatRejection(code, en), 'the log has the pool\'s reason', String(code));
        assert.strictEqual(formatRejection(code, zh), '原因見紀錄檔', String(code));
    }
}

function testFormatTimeAndDifficulty() {
    const moment = new Date(2026, 11, 23, 4, 5).getTime();
    for (const locale of ['en', 'zh-TW']) {
        const text = formatTime(moment, locale);
        assert.ok(text.includes('23'), `${locale}: day of month missing in "${text}"`);
        assert.ok(/0?4.05/.test(text), `${locale}: 24-hour time missing in "${text}"`);
    }
    assert.strictEqual(formatTime(NaN, 'en'), '');
    assert.strictEqual(formatTime(undefined, 'en'), '');
    // An unusable locale must not throw: the status line is built on every update.
    assert.ok(formatTime(moment, 'not a locale').length > 0);

    assert.strictEqual(formatDifficulty(1), '1');
    assert.strictEqual(formatDifficulty(0.001), '0.001');
    assert.strictEqual(formatDifficulty(0.000001), '0.000001');
    assert.strictEqual(formatDifficulty(10000), '10,000');
    assert.strictEqual(formatDifficulty(123456789), '123,500,000');
    for (const bad of [0, -1, NaN, null, undefined, '1']) {
        assert.strictEqual(formatDifficulty(bad), '?');
    }
}

module.exports = function run() {
    testCatalogsMatch();
    testEveryKeyThePageUsesExists();
    testResolveLocale();
    testTranslator();
    testUiStrings();
    testFormatHashrate();
    testFormatDuration();
    testFormatWait();
    testFormatRejection();
    testFormatTimeAndDifficulty();
    process.stdout.write('  i18n: catalog parity, page keys, locale choice, translator fallbacks and formatters\n');
};
