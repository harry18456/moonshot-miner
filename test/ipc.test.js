// The main-process side of IPC: every message is checked to come from the
// app's own window, and what goes wrong is logged without the arguments
// (they can hold the wallet address).
const assert = require('assert');
const { registerIpc } = require('../lib/ipc');

const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';

function setup({ trusted = () => true, handlers, listeners } = {}) {
    const world = { invoke: new Map(), on: new Map(), logged: [], checked: [], calls: [] };
    const log = (level) => (event, fields) => world.logged.push({ level, event, fields });
    registerIpc({
        ipcMain: {
            handle: (channel, handler) => {
                assert.ok(!world.invoke.has(channel), `${channel} registered twice`);
                world.invoke.set(channel, handler);
            },
            on: (channel, listener) => {
                assert.ok(!world.on.has(channel), `${channel} registered twice`);
                world.on.set(channel, listener);
            },
        },
        isTrustedSender: (event) => {
            world.checked.push(event);
            return trusted(event);
        },
        logger: { warn: log('warn'), error: log('error') },
        handlers: handlers || {
            echo: (...args) => {
                world.calls.push(['echo', ...args]);
                return args;
            },
            later: async (value) => {
                world.calls.push(['later', value]);
                await null;
                return value * 2;
            },
        },
        listeners: listeners || { ping: (...args) => world.calls.push(['ping', ...args]) },
    });
    return world;
}

// The fields a log entry may have: never the arguments of the call.
function assertNoArguments(world) {
    for (const { fields } of world.logged) {
        assert.ok(Object.keys(fields).every((key) => key === 'channel' || key === 'error'), JSON.stringify(Object.keys(fields)));
        assert.ok(!JSON.stringify(fields).includes(WALLET));
    }
}

async function registersTheChannelsItIsGiven() {
    const world = setup();
    assert.deepStrictEqual([...world.invoke.keys()], ['echo', 'later']);
    assert.deepStrictEqual([...world.on.keys()], ['ping']);
    const empty = setup({ handlers: {}, listeners: {} });
    assert.strictEqual(empty.invoke.size + empty.on.size, 0);
}

async function aTrustedRequestReachesItsHandler() {
    const world = setup();
    const event = { sender: 'the window' };
    assert.deepStrictEqual(await world.invoke.get('echo')(event, { walletAddress: WALLET }, 2), [{ walletAddress: WALLET }, 2]);
    assert.deepStrictEqual(world.calls, [['echo', { walletAddress: WALLET }, 2]], 'the handler gets the arguments, not the event');
    assert.deepStrictEqual(world.checked, [event], 'the sender check gets the event');
    assert.strictEqual(await world.invoke.get('later')(event, 21), 42, 'an asynchronous handler is awaited');
    assert.deepStrictEqual(await world.invoke.get('echo')(event), []);
    assert.deepStrictEqual(world.logged, []);

    world.on.get('ping')(event, 212);
    assert.deepStrictEqual(world.calls[world.calls.length - 1], ['ping', 212]);
}

async function anyoneElseIsTurnedAway() {
    // Anything but a clear yes counts as no.
    for (const answer of [false, undefined, null, 0, '', 'yes', 1, {}]) {
        const world = setup({ trusted: () => answer });
        await assert.rejects(world.invoke.get('echo')({}, { walletAddress: WALLET }), /^Error: Untrusted sender$/, String(answer));
        assert.strictEqual(world.on.get('ping')({}, WALLET), undefined);
        assert.deepStrictEqual(world.calls, [], `${String(answer)}: no handler ran`);
        assert.deepStrictEqual(world.logged, [
            { level: 'warn', event: 'ipc_rejected', fields: { channel: 'echo' } },
            { level: 'warn', event: 'ipc_rejected', fields: { channel: 'ping' } },
        ]);
    }

    // The check runs for every message: a window that navigated away loses its rights at once.
    let allowed = true;
    const world = setup({ trusted: () => allowed });
    await world.invoke.get('echo')({}, 1);
    allowed = false;
    await assert.rejects(world.invoke.get('echo')({}, 2), /Untrusted sender/);
    allowed = true;
    await world.invoke.get('echo')({}, 3);
    assert.deepStrictEqual(world.calls, [['echo', 1], ['echo', 3]]);
    assert.strictEqual(world.checked.length, 3);
}

async function aCheckThatFailsLetsNobodyIn() {
    const world = setup({ trusted: () => { throw new Error('the window is being destroyed'); } });
    await assert.rejects(world.invoke.get('echo')({}, WALLET), /Untrusted sender/);
    assert.doesNotThrow(() => world.on.get('ping')({}, WALLET));
    assert.deepStrictEqual(world.calls, []);
    assert.deepStrictEqual(world.logged.map((entry) => `${entry.level} ${entry.event} ${entry.fields.channel}`), [
        'error ipc_check_failed echo', 'warn ipc_rejected echo', 'error ipc_check_failed ping', 'warn ipc_rejected ping',
    ]);
    assert.match(world.logged[0].fields.error.message, /being destroyed/);
    assertNoArguments(world);
}

async function aFailingHandlerIsLoggedAndReported() {
    const boom = new Error('disk full');
    const world = setup({
        handlers: {
            sync: () => { throw boom; },
            async: async () => { throw boom; },
            odd: () => Promise.reject('not an Error object'), // eslint-disable-line prefer-promise-reject-errors
        },
        listeners: { resize: () => { throw boom; } },
    });
    await assert.rejects(world.invoke.get('sync')({}, { walletAddress: WALLET }), (error) => error === boom);
    await assert.rejects(world.invoke.get('async')({}, { walletAddress: WALLET }), (error) => error === boom);
    await assert.rejects(world.invoke.get('odd')({}), (error) => error === 'not an Error object');
    // A one-way message has nobody to report to: the failure must not escape.
    assert.doesNotThrow(() => world.on.get('resize')({}, 500));
    assert.deepStrictEqual(world.logged, [
        { level: 'error', event: 'ipc_failed', fields: { channel: 'sync', error: boom } },
        { level: 'error', event: 'ipc_failed', fields: { channel: 'async', error: boom } },
        { level: 'error', event: 'ipc_failed', fields: { channel: 'odd', error: 'not an Error object' } },
        { level: 'error', event: 'ipc_failed', fields: { channel: 'resize', error: boom } },
    ]);
    assertNoArguments(world);
}

module.exports = async function run() {
    await registersTheChannelsItIsGiven();
    await aTrustedRequestReachesItsHandler();
    await anyoneElseIsTurnedAway();
    await aCheckThatFailsLetsNobodyIn();
    await aFailingHandlerIsLoggedAndReported();
    process.stdout.write('  ipc: sender checked on every message, fail-closed, failures logged without arguments\n');
};
