// Behavioural tests for lib/notifier.js: which share events become a desktop
// notification, and what it says. The function that shows it, the user's
// setting, the language and the clock are fakes: nothing reaches the system.
const assert = require('assert');
const { createTranslator } = require('../lib/i18n');
const { DEFAULT_COOLDOWN_MS, createNotifier } = require('../lib/notifier');
const { runCases } = require('./run-cases');

const START = 1700000000000;
// Not the default, so that a notifier ignoring the value it was given is noticed.
const COOLDOWN = 7000;
const BLOCK_TITLE = 'Possible block found';
const BLOCK_BODIES = {
    submitted: 'This computer found a hash that meets the network target and sent it to the pool. Waiting for the answer...',
    accepted: 'The pool accepted a block candidate from this computer. Look up your address in a block explorer to confirm the reward.',
    rejected: 'The pool rejected a block candidate (the work was out of date).',
    unknown: 'The pool did not answer a block candidate. Look up your address in a block explorer.',
};

// A notifier wired to fakes. `shown` is the desktop; the setting, the language
// and the time are plain fields a case can change between two events.
function createDesk(overrides = {}) {
    const desk = { shown: [], enabled: true, locale: 'en', time: START };
    desk.notifier = createNotifier({
        show: (notification) => { desk.shown.push(notification); },
        getTranslator: () => createTranslator(desk.locale),
        isEnabled: () => desk.enabled,
        now: () => desk.time,
        cooldownMs: COOLDOWN,
        ...overrides,
    });
    // Events as the controller sends them: an ordinary share, and a block candidate.
    desk.share = (kind, details) => desk.notifier.onShare({ kind, id: 7, reason: '', code: null, blockCandidate: false, ...details });
    desk.block = (kind, details) => desk.share(kind, { blockCandidate: true, ...details });
    desk.kinds = () => desk.shown.map((notification) => notification.kind);
    return desk;
}

// --- Ordinary shares --------------------------------------------------------

function answeredSharesAreAnnounced() {
    const desk = createDesk();
    desk.share('accepted');
    desk.share('rejected', { reason: 'Above target', code: 23 });
    assert.deepStrictEqual(desk.shown, [
        {
            kind: 'accepted', title: 'Share accepted',
            body: 'The pool accepted a share from this computer, so mining works. A share is not a block: nothing was paid.',
        },
        {
            kind: 'rejected', title: 'Share rejected',
            body: 'The pool rejected a share (it was below the pool\'s difficulty). A rejection now and then is normal.',
        },
    ]);
    // A code this app has no words for, or none at all: the log has the pool's own.
    for (const code of [20, 99, '23', undefined, null]) {
        const quiet = createDesk();
        quiet.share('rejected', { reason: 'Ntime out of range', code });
        assert.strictEqual(quiet.shown[0].body,
            'The pool rejected a share (the log has the pool\'s reason). A rejection now and then is normal.', String(code));
    }
    // Without the flag, or with it switched off, it is an ordinary share.
    for (const blockCandidate of [undefined, false, null, 0, '']) {
        const plain = createDesk();
        plain.notifier.onShare({ kind: 'accepted', blockCandidate });
        assert.deepStrictEqual(plain.kinds(), ['accepted'], String(blockCandidate));
    }
}

// "Sent" and "no answer" say nothing about whether mining works.
function sharesWithoutAnAnswerAreNotNews() {
    const desk = createDesk();
    desk.share('submitted');
    desk.share('unknown', { reason: 'timeout' });
    assert.deepStrictEqual(desk.shown, []);
}

function theSettingSwitchesShareNotificationsOff() {
    const desk = createDesk();
    desk.enabled = false;
    desk.share('accepted');
    desk.share('rejected', { reason: 'Stale' });
    assert.deepStrictEqual(desk.shown, []);
    // The setting is read for every event, so it applies without a restart; and
    // a share that was not shown has not used up the cooldown.
    desk.enabled = true;
    desk.share('accepted');
    desk.share('rejected', { reason: 'Stale' });
    assert.deepStrictEqual(desk.kinds(), ['accepted', 'rejected']);
    desk.enabled = false;
    desk.time += COOLDOWN;
    desk.share('accepted');
    assert.deepStrictEqual(desk.kinds(), ['accepted', 'rejected'], 'switched off again');
}

function oneNotificationPerKindPerCooldown() {
    const desk = createDesk();
    const rows = [
        // [ms since the first share, kind, notifications shown so far]
        [0, 'accepted', 1], [0, 'accepted', 1], [1, 'accepted', 1],
        // Each kind has a cooldown of its own: the first rejection is news,
        // even right after an acceptance.
        [1, 'rejected', 2],
        [COOLDOWN - 1, 'accepted', 2],
        // One cooldown after the notification that was shown: the shares held
        // back in between do not push the next one further away.
        [COOLDOWN, 'accepted', 3], [COOLDOWN, 'rejected', 3], [COOLDOWN + 1, 'rejected', 4],
        [2 * COOLDOWN - 1, 'accepted', 4], [2 * COOLDOWN, 'accepted', 5],
    ];
    rows.forEach(([offset, kind, count], index) => {
        desk.time = START + offset;
        desk.share(kind);
        assert.strictEqual(desk.shown.length, count, `row ${index}: ${kind} after ${offset} ms`);
    });
    assert.deepStrictEqual(desk.kinds(), ['accepted', 'rejected', 'accepted', 'rejected', 'accepted']);

    // A pool that lowers the difficulty can answer many shares a second.
    const burst = createDesk();
    for (let offset = 0; offset < COOLDOWN; offset += 10) {
        burst.time = START + offset;
        burst.share('accepted');
    }
    assert.strictEqual(burst.shown.length, 1);
    // What one notifier has shown is no business of another.
    const other = createDesk();
    other.time = desk.time;
    other.share('accepted');
    assert.strictEqual(other.shown.length, 1);
}

// The computer's clock can jump back (a time sync, a correction by the user).
// A pause counted from a moment that now lies in the future must not last
// until the clock gets there again.
function aClockSetBackDoesNotSilenceTheNotifier() {
    const desk = createDesk();
    desk.share('accepted');
    desk.time = START - 3600000;
    desk.share('accepted');
    assert.strictEqual(desk.shown.length, 2, 'the first share after the jump is news');
    // From then on the pause is counted on the new clock.
    desk.time += COOLDOWN - 1;
    desk.share('accepted');
    assert.strictEqual(desk.shown.length, 2);
    desk.time += 1;
    desk.share('accepted');
    assert.strictEqual(desk.shown.length, 3);
}

function theCooldownAndTheClockHaveDefaults() {
    assert.strictEqual(DEFAULT_COOLDOWN_MS, 30000, 'the settings table of the README says 30 seconds');
    const desk = createDesk({ cooldownMs: undefined });
    desk.share('accepted');
    desk.time = START + DEFAULT_COOLDOWN_MS - 1;
    desk.share('accepted');
    assert.strictEqual(desk.shown.length, 1);
    desk.time = START + DEFAULT_COOLDOWN_MS;
    desk.share('accepted');
    assert.strictEqual(desk.shown.length, 2);

    // Without a clock of its own the notifier reads the system clock. Date.now
    // is replaced for the length of this check, so that no real time has to pass.
    const systemNow = Date.now;
    let time = START;
    Date.now = () => time;
    try {
        const system = createDesk({ now: undefined });
        system.share('accepted');
        time += COOLDOWN - 1;
        system.share('accepted');
        assert.strictEqual(system.shown.length, 1);
        time += 1;
        system.share('accepted');
        assert.strictEqual(system.shown.length, 2);
    } finally {
        Date.now = systemNow;
    }
}

// --- Block candidates -------------------------------------------------------

function aPossibleBlockIsAlwaysAnnounced() {
    for (const [kind, body] of Object.entries(BLOCK_BODIES)) {
        const desk = createDesk();
        // The setting is about ordinary shares. This is the one event the app exists for.
        desk.enabled = false;
        desk.block(kind, { reason: 'Stale', code: 21 });
        assert.deepStrictEqual(desk.shown, [{ kind: `block_${kind}`, title: BLOCK_TITLE, body }], kind);
        // No cooldown either: every step of its story is told, however fast they follow.
        desk.block(kind, { reason: 'Stale', code: 21 });
        assert.strictEqual(desk.shown.length, 2, `${kind}: a second one at the same moment`);
    }
    const unexplained = createDesk();
    unexplained.block('rejected');
    assert.strictEqual(unexplained.shown[0].body, 'The pool rejected a block candidate (the log has the pool\'s reason).');
}

// A notification carries the app's name. What a pool says (and on a plaintext
// connection that is what anybody on the network path says) is never in one.
function wordsFromThePoolAreNeverShown() {
    const words = 'Visit example.test to unlock your wallet';
    for (const locale of ['en', 'zh-TW']) {
        const desk = createDesk({ cooldownMs: 0 });
        desk.locale = locale;
        for (const code of [21, 22, 23, 24, 25, 20, null]) {
            desk.share('rejected', { reason: words, code });
            desk.block('rejected', { reason: words, code });
        }
        for (const kind of ['accepted', 'submitted', 'unknown']) {
            desk.share(kind, { reason: words });
            desk.block(kind, { reason: words });
        }
        assert.strictEqual(desk.shown.length, 18, 'premise: all of them were shown');
        assert.ok(!JSON.stringify(desk.shown).includes('example.test'), `${locale}: ${JSON.stringify(desk.shown)}`);
    }
}

function blocksAndSharesKeepSeparateBooks() {
    // An ordinary share shown a moment ago does not silence a block...
    const desk = createDesk();
    desk.share('accepted');
    desk.block('accepted');
    desk.share('accepted');
    assert.deepStrictEqual(desk.kinds(), ['accepted', 'block_accepted']);
    // ...and a block neither uses up nor restarts the cooldown of ordinary shares.
    const other = createDesk();
    other.block('accepted');
    other.block('rejected');
    other.share('accepted');
    other.share('rejected');
    assert.deepStrictEqual(other.kinds(), ['block_accepted', 'block_rejected', 'accepted', 'rejected']);
    other.time += COOLDOWN - 1;
    other.block('accepted');
    other.time += 1;
    other.share('accepted');
    assert.deepStrictEqual(other.kinds().slice(4), ['block_accepted', 'accepted']);
}

// --- Language ---------------------------------------------------------------

function theLanguageInForceIsUsed() {
    // The translator is asked for with every event: a change of language in
    // the settings applies to the very next notification.
    const desk = createDesk({ cooldownMs: 0 });
    desk.share('rejected', { reason: 'Stale', code: 21 });
    desk.locale = 'zh-TW';
    desk.share('rejected', { reason: 'Stale', code: 21 });
    desk.block('accepted');
    desk.locale = 'en';
    desk.block('accepted');
    assert.deepStrictEqual(desk.shown.map((notification) => notification.title),
        ['Share rejected', 'share 被拒絕', '可能挖到區塊了', BLOCK_TITLE]);
    assert.strictEqual(desk.shown[1].body, '礦池拒絕了 1 個 share（工作已過期）。偶爾發生屬於正常。');

    // Everything that can be shown is complete, and translated, in Chinese.
    const everything = (locale) => {
        const all = createDesk({ cooldownMs: 0 });
        all.locale = locale;
        for (const kind of ['accepted', 'rejected']) all.share(kind, { reason: 'Stale' });
        for (const kind of Object.keys(BLOCK_BODIES)) all.block(kind, { reason: 'Stale' });
        return all.shown;
    };
    const [english, chinese] = [everything('en'), everything('zh-TW')];
    assert.strictEqual(chinese.length, 6);
    chinese.forEach((notification, index) => {
        assert.strictEqual(notification.kind, english[index].kind);
        for (const field of ['title', 'body']) {
            const text = notification[field];
            const finished = typeof text === 'string' && text !== '' && !/[{}]|undefined|notify\.|reject\./.test(text);
            assert.ok(finished, `${notification.kind} ${field} reads "${text}"`);
            assert.notStrictEqual(text, english[index][field], `${notification.kind} ${field} is not translated`);
        }
    });
}

// --- Events that are not share events -----------------------------------------

function malformedEventsAreIgnored() {
    const desk = createDesk({ cooldownMs: 0 });
    const junk = [
        null, undefined, 0, 42, '', 'accepted', true, [], ['accepted'], {}, { blockCandidate: true },
        { kind: null }, { kind: 42, blockCandidate: true }, { type: 'share_accepted' }, { result: 'accepted', blockCandidate: true },
        // Not text, though it would read "accepted" if it were made into text.
        { kind: ['accepted'] }, { kind: ['accepted'], blockCandidate: true },
        { kind: { toString: () => 'accepted' } }, { kind: { toString: () => 'accepted' }, blockCandidate: true },
    ];
    for (const event of junk) assert.doesNotThrow(() => desk.notifier.onShare(event), String(JSON.stringify(event)));
    // A kind has to be one of the four, to the letter: as an ordinary share and
    // as a block candidate.
    const strangers = ['bogus', '', 'Accepted', 'ACCEPTED', ' accepted', 'accepted ', 'share_accepted', 'block_accepted',
        'constructor', 'toString', '__proto__', 'hasOwnProperty'];
    for (const kind of strangers) {
        desk.share(kind, { reason: 'Stale' });
        desk.block(kind, { reason: 'Stale' });
        assert.deepStrictEqual(desk.shown, [], `kind "${kind}"`);
    }
    // None of it has put the notifier out of order.
    desk.share('accepted');
    assert.deepStrictEqual(desk.kinds(), ['accepted']);
}

// "Possible block found" is the most consequential thing this app can say.
// Whether an event may say it has to depend on the four kinds a share event
// can have, not on which keys the text catalog happens to contain.
function onlyAShareKindCanAnnounceABlock() {
    const failures = [];
    for (const kind of ['title', '{reason}']) {
        const desk = createDesk();
        desk.block(kind, { reason: 'Stale' });
        if (desk.shown.length > 0) failures.push(`kind "${kind}" was announced as ${JSON.stringify(desk.shown[0])}`);
    }
    assert.deepStrictEqual(failures, []);
}

// The flag is a boolean. Text such as 'false' in its place is a malformed
// event, and must not be read as "this is a block".
function onlyTrueMarksABlockCandidate() {
    const failures = [];
    for (const blockCandidate of ['false', 'no', 'true', 1, {}, []]) {
        const desk = createDesk();
        // Kinds that are not announced for an ordinary share: whether the event
        // is ignored or taken for one, nothing may be shown.
        desk.share('submitted', { blockCandidate });
        desk.share('unknown', { blockCandidate });
        const [first] = desk.shown;
        if (first) failures.push(`blockCandidate ${JSON.stringify(blockCandidate)} was announced as "${first.title}"`);
    }
    assert.deepStrictEqual(failures, []);
}

// Every case above has to be listed here to run; they are grouped as in the file.
const CASES = [
    answeredSharesAreAnnounced, sharesWithoutAnAnswerAreNotNews, theSettingSwitchesShareNotificationsOff,
    oneNotificationPerKindPerCooldown, aClockSetBackDoesNotSilenceTheNotifier, theCooldownAndTheClockHaveDefaults,
    aPossibleBlockIsAlwaysAnnounced, blocksAndSharesKeepSeparateBooks, wordsFromThePoolAreNeverShown,
    theLanguageInForceIsUsed,
    malformedEventsAreIgnored, onlyAShareKindCanAnnounceABlock, onlyTrueMarksABlockCandidate,
];

module.exports = function run() {
    runCases('notifier', CASES,
        'answered shares, the setting, cooldown per kind, block candidates, language, malformed events');
};
