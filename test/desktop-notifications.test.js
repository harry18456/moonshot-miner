// Presenting a desktop notification: what Electron is given, what is logged,
// and that no failure here can reach the miner.
const assert = require('assert');
const { EventEmitter } = require('events');
const { MAX_LIVE, createDesktopNotifications } = require('../lib/desktop-notifications');

const ICON = '/app/icon.png';
const ACCEPTED = { kind: 'accepted', title: 'Moonshot Miner', body: 'The pool accepted a share.' };

function setup({ supported = true, muted, failOn = null, onClick } = {}) {
    const world = { shown: [], built: [], logged: [], clicks: 0, supportChecks: 0 };
    class Notification extends EventEmitter {
        constructor(options) {
            super();
            if (failOn === 'construct') throw new Error('no notification service');
            this.options = options;
            world.built.push(this);
        }

        show() {
            if (failOn === 'show') throw new Error('the toast could not be shown');
            world.shown.push(this);
        }

        static isSupported() {
            world.supportChecks++;
            if (failOn === 'support') throw new Error('cannot tell');
            return supported;
        }
    }
    const log = (level) => (event, fields) => world.logged.push({ level, event, fields });
    world.notifications = createDesktopNotifications({
        Notification,
        iconPath: ICON,
        logger: { info: log('info'), warn: log('warn') },
        onClick: onClick || (() => { world.clicks++; }),
        ...(muted === undefined ? {} : { muted }),
    });
    return world;
}

function showsWhatItIsGiven() {
    const world = setup();
    assert.strictEqual(world.notifications.show(ACCEPTED), undefined);
    assert.strictEqual(world.built.length, 1);
    assert.deepStrictEqual(world.built[0].options, { title: 'Moonshot Miner', body: 'The pool accepted a share.', icon: ICON });
    assert.deepStrictEqual(world.shown, [world.built[0]], 'shown once');
    assert.deepStrictEqual(world.logged, [{ level: 'info', event: 'notification_shown', fields: { kind: 'accepted' } }],
        'the log says what kind it was, not what it said');
    assert.strictEqual(world.notifications.liveCount(), 1);
}

function staysQuietWhereItCannotOrMustNot() {
    const unsupported = setup({ supported: false });
    unsupported.notifications.show(ACCEPTED);
    assert.strictEqual(unsupported.built.length, 0);
    assert.deepStrictEqual(unsupported.logged, [{ level: 'info', event: 'notification_skipped', fields: { kind: 'accepted' } }]);

    // Automated runs: nothing may pop up on the developer's desktop.
    const muted = setup({ muted: true });
    muted.notifications.show(ACCEPTED);
    assert.strictEqual(muted.built.length, 0);
    assert.strictEqual(muted.supportChecks, 0, 'not even asked');
    assert.deepStrictEqual(muted.logged, [{ level: 'info', event: 'notification_skipped', fields: { kind: 'accepted' } }]);
    assert.strictEqual(muted.notifications.liveCount(), 0);

    const loud = setup({ muted: false });
    loud.notifications.show(ACCEPTED);
    assert.strictEqual(loud.built.length, 1);
}

function aClickGoesToTheApp() {
    const world = setup();
    world.notifications.show(ACCEPTED);
    world.notifications.show({ ...ACCEPTED, kind: 'rejected' });
    assert.strictEqual(world.notifications.liveCount(), 2);
    world.built[0].emit('click', {});
    assert.strictEqual(world.clicks, 1);
    assert.strictEqual(world.notifications.liveCount(), 1, 'a clicked notification is gone');
    world.built[1].emit('close', {});
    assert.strictEqual(world.clicks, 1, 'closing is not clicking');
    assert.strictEqual(world.notifications.liveCount(), 0);

    // The click handler of the app fails: logged, and nothing else happens.
    const failing = setup({ onClick: () => { throw new Error('the window is gone'); } });
    failing.notifications.show(ACCEPTED);
    assert.doesNotThrow(() => failing.built[0].emit('click', {}));
    const warning = failing.logged.find((entry) => entry.event === 'notification_click_failed');
    assert.strictEqual(warning.level, 'warn');
    assert.strictEqual(warning.fields.kind, 'accepted');
    assert.match(warning.fields.error.message, /the window is gone/);
    assert.strictEqual(failing.notifications.liveCount(), 0);
}

function aToastWindowsCouldNotShowIsLogged() {
    const world = setup();
    world.notifications.show(ACCEPTED);
    world.built[0].emit('failed', {}, 'The notification platform is unavailable');
    assert.deepStrictEqual(world.logged[1], {
        level: 'warn', event: 'notification_failed',
        fields: { kind: 'accepted', error: 'The notification platform is unavailable' },
    });
    assert.strictEqual(world.notifications.liveCount(), 0);
    assert.strictEqual(world.clicks, 0);
}

function neverHoldsMoreThanItsLimit() {
    // The operating system does not always report that a notification is gone.
    const world = setup();
    for (let i = 0; i < MAX_LIVE * 3; i++) {
        world.notifications.show(ACCEPTED);
        assert.ok(world.notifications.liveCount() <= MAX_LIVE, `after ${i + 1}`);
    }
    assert.strictEqual(world.notifications.liveCount(), MAX_LIVE);
    assert.strictEqual(world.shown.length, MAX_LIVE * 3, 'every one of them was shown');
    assert.ok(MAX_LIVE >= 1 && MAX_LIVE <= 100);
    // The newest are the ones kept: they are the ones still on screen.
    world.built[world.built.length - 1].emit('close', {});
    assert.strictEqual(world.notifications.liveCount(), MAX_LIVE - 1);
    world.built[0].emit('close', {});
    assert.strictEqual(world.notifications.liveCount(), MAX_LIVE - 1, 'the oldest had already made room');
}

function noFailureLeavesThisModule() {
    for (const failOn of ['construct', 'show', 'support']) {
        const world = setup({ failOn });
        assert.doesNotThrow(() => world.notifications.show(ACCEPTED), failOn);
        assert.strictEqual(world.logged.length, 1, failOn);
        assert.strictEqual(world.logged[0].level, 'warn', failOn);
        assert.strictEqual(world.logged[0].event, 'notification_failed', failOn);
        assert.strictEqual(world.logged[0].fields.kind, 'accepted', failOn);
        assert.ok(world.logged[0].fields.error instanceof Error, failOn);
        assert.strictEqual(world.notifications.liveCount(), 0, `${failOn}: nothing is kept for a notification nobody saw`);
    }
    for (const nothing of [undefined, null]) {
        const world = setup();
        assert.doesNotThrow(() => world.notifications.show(nothing));
        assert.strictEqual(world.built.length, 0);
        assert.strictEqual(world.logged[0].event, 'notification_failed');
    }
}

module.exports = function run() {
    showsWhatItIsGiven();
    staysQuietWhereItCannotOrMustNot();
    aClickGoesToTheApp();
    aToastWindowsCouldNotShowIsLogged();
    neverHoldsMoreThanItsLimit();
    noFailureLeavesThisModule();
    process.stdout.write('  desktop-notifications: content, muting, clicks, the bounded keep-alive set, failures stay inside\n');
};
