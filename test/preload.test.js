// The preload script is the whole attack surface the page can reach, so its
// shape is pinned down exactly: which functions exist, which channel each one
// uses, and that nothing of Electron leaks through.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PRELOAD = path.join(__dirname, '..', 'preload.js');

function loadPreload() {
    const calls = [];
    const listeners = {};
    const worlds = {};
    const required = [];
    const ipcRenderer = {
        invoke: (channel, ...args) => {
            calls.push(['invoke', channel, args]);
            return Promise.resolve(`answer:${channel}`);
        },
        send: (channel, ...args) => { calls.push(['send', channel, args]); },
        on: (channel, listener) => {
            listeners[channel] = listener;
            return ipcRenderer; // the real one returns itself (chainable)
        },
    };
    const context = {
        require(id) {
            required.push(id);
            if (id !== 'electron') throw new Error(`module not found: ${id}`);
            return { contextBridge: { exposeInMainWorld: (name, value) => { worlds[name] = value; } }, ipcRenderer };
        },
    };
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(PRELOAD, 'utf8'), context, { filename: PRELOAD });
    return { calls, listeners, worlds, required, ipcRenderer };
}

async function testExposesExactlyTheApi() {
    const { worlds, required } = loadPreload();
    // A sandboxed preload can load nothing but 'electron'.
    assert.deepStrictEqual(required, ['electron']);
    assert.deepStrictEqual(Object.keys(worlds), ['api']);
    assert.deepStrictEqual(Object.keys(worlds.api).sort(), [
        'bootstrap', 'hideWindow', 'onView', 'openLogs', 'quit', 'resize', 'saveConfig', 'startMiner', 'stopMiner',
    ]);
    for (const [name, member] of Object.entries(worlds.api)) {
        assert.strictEqual(typeof member, 'function', `api.${name} must be a function`);
    }
}

async function testRequestsUseTheirChannel() {
    const { worlds, calls } = loadPreload();
    const { api } = worlds;
    const config = { walletAddress: 'x', cpuLimit: 50 };

    assert.strictEqual(await api.bootstrap(), 'answer:bootstrap');
    assert.strictEqual(await api.saveConfig(config), 'answer:save-config');
    assert.strictEqual(await api.startMiner(), 'answer:start-miner');
    assert.strictEqual(await api.stopMiner(), 'answer:stop-miner');
    assert.strictEqual(await api.openLogs(), 'answer:open-logs');
    assert.strictEqual(api.resize(321), undefined);
    assert.strictEqual(api.hideWindow(), undefined);
    assert.strictEqual(api.quit(), undefined);

    assert.strictEqual(calls.length, 8);
    const [bootstrap, save, start, stop, logs, resize, hide, quit] = calls;
    assert.deepStrictEqual(bootstrap.slice(0, 2), ['invoke', 'bootstrap']);
    assert.strictEqual(bootstrap[2].length, 0);
    assert.deepStrictEqual(save.slice(0, 2), ['invoke', 'save-config']);
    assert.strictEqual(save[2].length, 1);
    assert.strictEqual(save[2][0], config);
    assert.deepStrictEqual(start.slice(0, 2), ['invoke', 'start-miner']);
    assert.deepStrictEqual(stop.slice(0, 2), ['invoke', 'stop-miner']);
    assert.deepStrictEqual(logs.slice(0, 2), ['invoke', 'open-logs']);
    assert.deepStrictEqual(resize.slice(0, 2), ['send', 'resize']);
    assert.strictEqual(resize[2].length, 1);
    assert.strictEqual(resize[2][0], 321);
    assert.deepStrictEqual(hide.slice(0, 2), ['send', 'hide-window']);
    assert.strictEqual(hide[2].length, 0);
    assert.deepStrictEqual(quit.slice(0, 2), ['send', 'quit']);
    assert.strictEqual(quit[2].length, 0);

    // Extra arguments from the page are not forwarded to the main process.
    api.startMiner('extra', { more: true });
    api.hideWindow('extra');
    api.quit('extra');
    assert.strictEqual(calls[8][2].length, 0);
    assert.strictEqual(calls[9][2].length, 0);
    assert.strictEqual(calls[10][2].length, 0);
}

async function testViewsArriveWithoutTheEvent() {
    const { worlds, listeners, ipcRenderer } = loadPreload();
    const received = [];
    // ipcRenderer.on() returns the emitter itself; handing that to the page
    // would give it the whole IPC object.
    const returned = worlds.api.onView((...args) => { received.push(args); });
    assert.notStrictEqual(returned, ipcRenderer);
    assert.strictEqual(returned, undefined);

    assert.deepStrictEqual(Object.keys(listeners), ['view']);
    const event = { sender: ipcRenderer, ports: [] };
    const view = { phase: 'IDLE' };
    listeners.view(event, view, 'ignored extra');
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].length, 1, 'only the view reaches the page');
    assert.strictEqual(received[0][0], view);
}

module.exports = async function run() {
    await testExposesExactlyTheApi();
    await testRequestsUseTheirChannel();
    await testViewsArriveWithoutTheEvent();
    process.stdout.write('  preload: exact API surface, channel per call, and no Electron object reaching the page\n');
};
