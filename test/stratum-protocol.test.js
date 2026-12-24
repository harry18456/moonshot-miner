const assert = require('assert');
const {
    sanitizeText,
    describePoolError,
    poolErrorCode,
    classifyMessage,
    decodeHex,
    parseSubscribeResult,
    parseNotifyParams,
    parseDifficulty,
    MAX_DIFFICULTY,
    reconnectDelay,
    reconnectWaitMs,
    refusalWaitMs,
} = require('../lib/stratum-protocol');

const validNotify = () => ['job1', 'ab'.repeat(32), '0100', '00ff', ['cd'.repeat(32)],
    '20000000', '1d00ffff', '5e9e7c00', true];

module.exports = function run() {
    // sanitizeText: single line, no control characters, bounded.
    assert.strictEqual(sanitizeText('  Above   target \r\n'), 'Above target');
    assert.strictEqual(sanitizeText('a\u0000b\u001bc\u007fd\u2028e'), 'a b c d e');
    assert.strictEqual(sanitizeText('x'.repeat(500)).length, 160);
    assert.ok(sanitizeText('x'.repeat(500)).endsWith('...'));
    assert.strictEqual(sanitizeText('abcdefghij', 8), 'abcde...');
    for (const value of [null, undefined, 42, {}, [], true]) assert.strictEqual(sanitizeText(value), '');
    // Characters that are not seen but change what is seen: text that runs
    // backwards, zero-width joins, invisible tags. They take no room, so they
    // are taken out and the text reads as it looks.
    assert.strictEqual(sanitizeText('a\u202eb\u2067c\u2069d\u200be\u200df\u{e0001}g\ufeffh\u034fi\ufe0fj\u00adk'), 'abcdefghijk');
    assert.strictEqual(sanitizeText('\u202e\u200b'), '');
    // Private-use and control characters have no agreed look: a gap is left.
    assert.strictEqual(sanitizeText('h\ue000i\u0085j'), 'h i j');
    // Blanks and fillers: with forty of them in front, the text would begin on
    // a later line, away from the label that says whose words it is.
    for (const blank of ['\u3164', '\u115f', '\u1160', '\uffa0', '\u2800', '\u3000', '\u00a0', '\u2003', '\u180e', '\u17b4', '\u{e0020}']) {
        const name = `U+${blank.codePointAt(0).toString(16).toUpperCase()}`;
        assert.strictEqual(sanitizeText(`${blank.repeat(40)}Pool closing${blank.repeat(40)}`), 'Pool closing', name);
        assert.ok(['Pool closing', 'Poolclosing'].includes(sanitizeText(`Pool${blank.repeat(40)}closing`)), name);
    }
    assert.strictEqual(sanitizeText('half \ud83d of a pair'), 'half of a pair', 'a lone surrogate is not text');
    // What people write stays as it is.
    for (const text of ['礦池訊息：維護中', 'Größe çà et là', 'block found 🎉', 'Ελληνικά العربية']) {
        assert.strictEqual(sanitizeText(text), text);
    }
    // The cut never leaves half a character behind.
    const cut = sanitizeText(`${'x'.repeat(156)}🎉 and more text`);
    assert.strictEqual(cut, `${'x'.repeat(156)}...`);

    // describePoolError: every shape seen from real pools.
    assert.strictEqual(describePoolError([23, 'Above target', null]), 'Above target');
    assert.strictEqual(describePoolError('Invalid bitcoin address'), 'Invalid bitcoin address',
        'a bare string must not be indexed like an array');
    assert.strictEqual(describePoolError({ code: 21, message: 'Job not found' }), 'Job not found');
    assert.strictEqual(describePoolError([21, null, null]), 'code 21');
    assert.strictEqual(describePoolError({ code: 25 }), 'code 25');
    assert.strictEqual(describePoolError(24), 'code 24');
    for (const empty of [null, undefined, false, '', '   ', [], {}, [null], true]) {
        assert.strictEqual(describePoolError(empty, 'fallback'), 'fallback', JSON.stringify(empty));
    }
    assert.strictEqual(describePoolError(null), 'no reason given');
    assert.strictEqual(describePoolError(`bad\n${'y'.repeat(400)}`).length, 160, 'pool text is bounded');

    assert.strictEqual(poolErrorCode([23, 'Above target', null]), 23);
    assert.strictEqual(poolErrorCode({ code: 21 }), 21);
    assert.strictEqual(poolErrorCode(24), 24);
    for (const none of ['Invalid bitcoin address', null, undefined, {}, [], ['text']]) {
        assert.strictEqual(poolErrorCode(none), null);
    }

    // classifyMessage: only a message without a method may be a response.
    assert.strictEqual(classifyMessage({ id: 1, result: true, error: null }), 'response');
    assert.strictEqual(classifyMessage({ id: 100, result: null, error: [23, 'x', null] }), 'response');
    assert.strictEqual(classifyMessage({ result: false, error: 'Invalid bitcoin address', id: 2 }), 'response');
    assert.strictEqual(classifyMessage({ id: null, method: 'mining.notify', params: [] }), 'notification');
    assert.strictEqual(classifyMessage({ method: 'mining.set_difficulty', params: [1] }), 'notification');
    assert.strictEqual(classifyMessage({ id: 1, method: 'client.get_version', params: [] }), 'request');
    assert.strictEqual(classifyMessage({ id: 0, method: 'x' }), 'request', 'id 0 is a real id');
    for (const bad of [null, undefined, 42, 'text', [], [1, 2], {}, { id: 7 }, { method: 5, result: true }, { method: '' , id: 1 }]) {
        assert.strictEqual(classifyMessage(bad), 'invalid', JSON.stringify(bad));
    }

    // decodeHex: type and size are checked before any allocation.
    assert.strictEqual(decodeHex('00ff', { name: 'x' }).toString('hex'), '00ff');
    assert.strictEqual(decodeHex('ABCD', { name: 'x', bytes: 2 }).toString('hex'), 'abcd');
    assert.strictEqual(decodeHex('', { name: 'x' }).length, 0);
    assert.throws(() => decodeHex({ length: 20000000 }, { name: 'prevhash', bytes: 32 }), /prevhash is not a string/);
    assert.throws(() => decodeHex(['00'], { name: 'x' }), /not a string/);
    assert.throws(() => decodeHex('abc', { name: 'x' }), /not valid hex/);
    assert.throws(() => decodeHex('zz', { name: 'x' }), /not valid hex/);
    assert.throws(() => decodeHex('00 ', { name: 'x' }), /not valid hex/);
    assert.throws(() => decodeHex('0011', { name: 'x', bytes: 4 }), /must be 4 bytes, got 2/);
    assert.throws(() => decodeHex('', { name: 'x', minBytes: 1 }), /too short/);
    assert.throws(() => decodeHex('00'.repeat(5), { name: 'x', maxBytes: 4 }), /too long/);

    // parseSubscribeResult.
    const subscription = parseSubscribeResult([[['mining.notify', 'id']], '7c85446b', 8]);
    assert.strictEqual(subscription.extraNonce1.toString('hex'), '7c85446b');
    assert.strictEqual(subscription.extraNonce2Size, 8);
    for (const bad of [null, 'x', [], [[], 'abcd'], [[], '', 4], [[], 'zz', 4], [[], 'abc', 4],
        [[], 'ab'.repeat(17), 4], [[], 'abcd', 0], [[], 'abcd', 9], [[], 'abcd', 2.5], [[], 'abcd', '4'], [[], 1234, 4]]) {
        assert.throws(() => parseSubscribeResult(bad), Error, JSON.stringify(bad));
    }

    // parseNotifyParams: the happy path keeps every field.
    const parsed = parseNotifyParams(validNotify());
    assert.strictEqual(parsed.jobId, 'job1');
    assert.strictEqual(parsed.prevHash.length, 32);
    assert.strictEqual(parsed.coinb1.toString('hex'), '0100');
    assert.strictEqual(parsed.coinb2.toString('hex'), '00ff');
    assert.strictEqual(parsed.merkleBranch.length, 1);
    assert.strictEqual(parsed.merkleBranch[0].length, 32);
    assert.strictEqual(parsed.version.toString('hex'), '20000000');
    assert.strictEqual(parsed.nbits.toString('hex'), '1d00ffff');
    assert.strictEqual(parsed.ntime.toString('hex'), '5e9e7c00');
    assert.strictEqual(parsed.cleanJobs, true);
    const emptyBranch = validNotify();
    emptyBranch[4] = [];
    assert.deepStrictEqual(parseNotifyParams(emptyBranch).merkleBranch, []);
    const numericId = validNotify();
    numericId[0] = 12345;
    assert.strictEqual(parseNotifyParams(numericId).jobId, 12345, 'a numeric job id is echoed back as a number');
    for (const id of ['661a2f0b00000012', 'x'.repeat(128), '!~', 'a/b+c=d_e-f.g:h']) {
        const params = validNotify();
        params[0] = id;
        assert.strictEqual(parseNotifyParams(params).jobId, id);
    }
    for (const flag of [false, 'true', 1, null, undefined]) {
        const params = validNotify();
        params[8] = flag;
        assert.strictEqual(parseNotifyParams(params).cleanJobs, false, `only a real true is clean: ${flag}`);
    }

    // parseNotifyParams: each field is checked.
    const broken = [
        [0, ''], [0, 'x'.repeat(129)], [0, 'a\nb'], [0, null], [0, 1.5], [0, {}],
        // The job id goes into the log and back to the pool: plain visible ASCII only.
        [0, 'a b'], [0, 'a\u2028b'], [0, 'a\u0085b'], [0, 'a\u202eb'], [0, 'job\u00e9'], [0, '工作'], [0, 'a\u007fb'],
        [1, 'ab'.repeat(31)], [1, 'zz'.repeat(32)], [1, { length: 20000000 }], [1, 5],
        [2, ''], [2, 'abc'], [2, 'ab'.repeat(10001)], [2, null],
        [3, ''], [3, 'ab'.repeat(10001)], [3, ['00']],
        [4, 'not a list'], [4, ['ab'.repeat(31)]], [4, [5]], [4, new Array(25).fill('ab'.repeat(32))],
        [5, '2000'], [5, 'zzzzzzzz'], [6, '1d00ff'], [7, '5e9e7c0000'], [7, 1587444736],
    ];
    for (const [index, value] of broken) {
        const params = validNotify();
        params[index] = value;
        assert.throws(() => parseNotifyParams(params), Error, `param ${index} = ${JSON.stringify(value)?.slice(0, 40)}`);
    }
    for (const bad of [null, undefined, 'x', {}, [], validNotify().slice(0, 8)]) {
        assert.throws(() => parseNotifyParams(bad), /9 params/);
    }
    const deepest = validNotify();
    deepest[4] = new Array(24).fill('ab'.repeat(32));
    assert.strictEqual(parseNotifyParams(deepest).merkleBranch.length, 24);

    // parseDifficulty.
    assert.strictEqual(parseDifficulty([1]), 1);
    assert.strictEqual(parseDifficulty([10000]), 10000);
    assert.strictEqual(parseDifficulty([0.001]), 0.001);
    assert.strictEqual(parseDifficulty(['2.5']), 2.5, 'some pools send the number as text');
    for (const bad of [null, undefined, 'x', [], [0], [-1], [NaN], [Infinity], ['abc'], [''], [' '], [null], [true], [[1]], [{}]]) {
        assert.strictEqual(parseDifficulty(bad), null, JSON.stringify(bad));
    }
    // No share has to be harder than a block, and Bitcoin's own difficulty is
    // about 1.5e14 (2026). A larger number than the ceiling is the ceiling:
    // the window has to print it, and the time a share takes at it.
    assert.ok(MAX_DIFFICULTY >= 1e18 && MAX_DIFFICULTY <= 1e21, 'far above Bitcoin\'s, and short enough to print');
    assert.strictEqual(parseDifficulty([MAX_DIFFICULTY]), MAX_DIFFICULTY);
    for (const huge of [MAX_DIFFICULTY * 1.01, 1e290, Number.MAX_VALUE, '1e300']) {
        assert.strictEqual(parseDifficulty([huge]), MAX_DIFFICULTY, String(huge));
    }

    // reconnectDelay: 5 s doubling to 60 s, plus up to 20 % jitter.
    assert.deepStrictEqual([0, 1, 2, 3, 4, 5, 50].map(attempt => reconnectDelay(attempt, 0)),
        [5000, 10000, 20000, 40000, 60000, 60000, 60000]);
    assert.strictEqual(reconnectDelay(0, 1), 6000);
    assert.strictEqual(reconnectDelay(4, 0.5), 66000);
    assert.strictEqual(reconnectDelay(-3, 0), 5000);
    assert.strictEqual(reconnectDelay(NaN, NaN), 5000);
    assert.strictEqual(reconnectDelay(2.9, 0), 20000);
    for (let i = 0; i < 50; i++) {
        const delay = reconnectDelay(1);
        assert.ok(delay >= 10000 && delay <= 12000, `default jitter stays in range: ${delay}`);
    }

    // refusalWaitMs: 1, 5, 15, then every 30 minutes, plus up to 20 % jitter.
    assert.deepStrictEqual([0, 1, 2, 3, 4, 50].map((refusals) => refusalWaitMs(refusals, 0) / 60000), [1, 5, 15, 30, 30, 30]);
    assert.strictEqual(refusalWaitMs(0, 1), 72000);
    assert.strictEqual(refusalWaitMs(3, 0.5), 1980000);
    for (const sloppy of [-3, NaN, undefined, '2', Infinity]) {
        const wait = refusalWaitMs(sloppy, NaN);
        assert.ok(wait === 60000 || wait === 1800000, `${sloppy} gives a wait from the table: ${wait}`);
    }
    for (let i = 0; i < 50; i++) {
        const wait = refusalWaitMs(1);
        assert.ok(wait >= 300000 && wait <= 360000, `default jitter stays in range: ${wait}`);
    }

    // reconnectWaitMs: bounded, and it never looks at the host or port.
    assert.strictEqual(reconnectWaitMs(['evil.example', 4444, 5]), 5000);
    assert.strictEqual(reconnectWaitMs(['evil.example', 4444, 0]), 1000);
    assert.strictEqual(reconnectWaitMs(['evil.example', 4444, 86400]), 60000);
    assert.strictEqual(reconnectWaitMs(['evil.example', 4444, '7']), 7000);
    for (const bad of [null, undefined, [], ['host'], ['host', 1, 'soon'], 'x', {}]) {
        assert.strictEqual(reconnectWaitMs(bad), 1000, JSON.stringify(bad));
    }

    process.stdout.write('  stratum-protocol: text, errors, message roles, hex, subscribe, notify, difficulty and backoff rules\n');
};
