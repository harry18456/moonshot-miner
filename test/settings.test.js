// The settings: first run, upgrade from 1.1.x, saving, and the language that
// follows from them.
const assert = require('assert');
const { CONFIG_KEY, createSettings } = require('../lib/settings');
const { DEFAULT_CONFIG } = require('../lib/config-validation');

const WALLET = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const SEGWIT = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const KEYS = ['walletAddress', 'cpuLimit', 'minimalMode', 'autoStart', 'openAtLogin', 'notifyShares', 'language'];
const SAVED = Object.freeze({
    walletAddress: WALLET, cpuLimit: 30, minimalMode: true, autoStart: true, openAtLogin: false, notifyShares: false, language: 'en',
});

// A store like lib/json-store: get(key) and set(key, value) -> written or not.
function memoryStore(initial, { failing = false } = {}) {
    const store = {
        data: initial === undefined ? {} : { [CONFIG_KEY]: initial },
        writes: [],
        failing,
        get: (key) => store.data[key],
        set(key, value) {
            store.writes.push([key, value]);
            if (store.failing) return false;
            store.data[key] = JSON.parse(JSON.stringify(value));
            return true;
        },
    };
    return store;
}

const open = (initial, deps = {}) => {
    const store = memoryStore(initial, deps);
    return { store, settings: createSettings({ store, systemLocale: 'en-US', ...deps }) };
};

function firstRun() {
    const { store, settings } = open(undefined);
    assert.strictEqual(CONFIG_KEY, 'config');
    assert.deepStrictEqual(settings.getConfig(), { ...DEFAULT_CONFIG });
    assert.deepStrictEqual(Object.keys(settings.getConfig()), KEYS);
    assert.deepStrictEqual(store.writes, [['config', { ...DEFAULT_CONFIG }]], 'the defaults are written once');
    assert.strictEqual(settings.getConfig().walletAddress, '', 'no address until the user gives one');

    // Development only: an address from .env seeds the very first run...
    const seeded = open(undefined, { defaultWallet: `  ${WALLET}  ` });
    assert.strictEqual(seeded.settings.getConfig().walletAddress, WALLET);
    assert.strictEqual(seeded.store.data.config.walletAddress, WALLET);
    // ...and never replaces what is stored, not even an address the user removed.
    assert.strictEqual(open({ ...SAVED, walletAddress: '' }, { defaultWallet: WALLET }).settings.getConfig().walletAddress, '');
    assert.strictEqual(open(SAVED, { defaultWallet: SEGWIT }).settings.getConfig().walletAddress, WALLET);
    // A seed that is not an address is not checked here: starting is refused later.
    assert.strictEqual(open(undefined, { defaultWallet: 42 }).settings.getConfig().walletAddress, '');
}

function loadsWhatWasStored() {
    const { store, settings } = open(SAVED);
    assert.deepStrictEqual(settings.getConfig(), { ...SAVED });
    assert.deepStrictEqual(store.writes, [], 'nothing to correct, nothing written');
    assert.ok(Object.isFrozen(settings.getConfig()), 'nobody can change the settings behind the back of save()');
}

function upgradesSettingsOfVersion11() {
    // Exactly what version 1.1.2 wrote: `intensity` is a pause in milliseconds.
    const legacy = { walletAddress: WALLET, intensity: 1000, minimalMode: false, autoStart: true, openAtLogin: true };
    const { store, settings } = open(legacy);
    assert.deepStrictEqual(settings.getConfig(), {
        walletAddress: WALLET, cpuLimit: 9, minimalMode: false, autoStart: true, openAtLogin: true, notifyShares: true, language: 'auto',
    });
    assert.strictEqual(store.writes.length, 1, 'the new shape is written back once');
    assert.deepStrictEqual(Object.keys(store.data.config), KEYS, 'without the old key');
    assert.strictEqual(open({ ...legacy, intensity: 100 }).settings.getConfig().cpuLimit, 50);
    assert.strictEqual(open({ ...legacy, intensity: 0 }).settings.getConfig().cpuLimit, 100);

    // The next start finds nothing left to do.
    const again = createSettings({ store, systemLocale: 'en-US' });
    assert.deepStrictEqual(again.getConfig(), settings.getConfig());
    assert.strictEqual(store.writes.length, 1);
}

function repairsDamagedSettings() {
    for (const damaged of [null, 'text', 42, [], ['a'], true]) {
        const { store, settings } = open(damaged, { defaultWallet: WALLET });
        assert.deepStrictEqual(settings.getConfig(), { ...DEFAULT_CONFIG }, JSON.stringify(damaged));
        assert.deepStrictEqual(store.data.config, { ...DEFAULT_CONFIG });
    }
    const partly = open({ walletAddress: WALLET, cpuLimit: 'fast', language: 'klingon', minimalMode: 1, extra: { nested: true } });
    assert.deepStrictEqual(partly.settings.getConfig(), { ...DEFAULT_CONFIG, walletAddress: WALLET, minimalMode: true },
        'what can be kept is kept');
    assert.deepStrictEqual(Object.keys(partly.store.data.config), KEYS);
    // A stored address that is no longer acceptable is kept: the user must see and fix it.
    assert.strictEqual(open({ ...SAVED, walletAddress: 'not-an-address' }).settings.getConfig().walletAddress, 'not-an-address');
}

function savesAChange() {
    const { store, settings } = open(SAVED);
    const result = settings.save({ ...SAVED, cpuLimit: 80, language: 'zh-TW' });
    assert.deepStrictEqual(result, {
        ok: true, config: { ...SAVED, cpuLimit: 80, language: 'zh-TW' }, changed: ['cpuLimit', 'language'], persisted: true,
    });
    assert.strictEqual(settings.getConfig(), result.config);
    assert.ok(Object.isFrozen(result.config));
    assert.deepStrictEqual(store.data.config, result.config);
    assert.deepStrictEqual(store.writes.length, 1);

    assert.deepStrictEqual(settings.save(result.config).changed, [], 'saving the same again changes nothing');
    assert.deepStrictEqual(settings.save({ ...result.config, walletAddress: SEGWIT }).changed, ['walletAddress']);
    assert.deepStrictEqual(settings.save({ ...settings.getConfig(), walletAddress: '' }).changed, ['walletAddress'],
        'the address can be removed');
    assert.strictEqual(settings.getConfig().walletAddress, '');

    // What the page sends is untrusted: unknown keys go, wrong types are coerced.
    const coerced = settings.save({
        ...JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted": true}}, "extra": "x"}'),
        walletAddress: `\t${SEGWIT.toUpperCase()} `, cpuLimit: '500', minimalMode: 'yes', autoStart: 0, openAtLogin: null,
        notifyShares: undefined, language: 'fr',
    });
    assert.deepStrictEqual(coerced.config, {
        walletAddress: SEGWIT, cpuLimit: 100, minimalMode: true, autoStart: false, openAtLogin: false, notifyShares: false, language: 'auto',
    });
    assert.deepStrictEqual(Object.keys(coerced.config), KEYS);
    assert.strictEqual(Object.getPrototypeOf(coerced.config), Object.prototype);
    assert.strictEqual({}.polluted, undefined);
    assert.strictEqual(settings.getConfig().notifyShares, false, 'a key without a value is not part of the request');
}

function aPartialSaveKeepsTheRest() {
    const { store, settings } = open(SAVED);
    assert.deepStrictEqual(settings.save({ cpuLimit: 80 }).config, { ...SAVED, cpuLimit: 80 });
    assert.deepStrictEqual(settings.save({ language: 'auto' }).changed, ['language']);
    for (const nothing of [{}, null, undefined, 'text', 42, [], [{ walletAddress: '' }]]) {
        const result = settings.save(nothing);
        assert.strictEqual(result.ok, true, JSON.stringify(nothing));
        assert.deepStrictEqual(result.changed, [], JSON.stringify(nothing));
        assert.strictEqual(settings.getConfig().walletAddress, WALLET, 'a save that says nothing never removes the address');
    }
    // A list is not a settings form, whatever is attached to it.
    assert.deepStrictEqual(settings.save(Object.assign([], { walletAddress: '', cpuLimit: 1 })).changed, []);
    assert.deepStrictEqual(store.data.config, { ...SAVED, cpuLimit: 80, language: 'auto' });
    // The old key means nothing once the new one exists.
    assert.strictEqual(settings.save({ intensity: 0 }).config.cpuLimit, 80);
}

function refusesAnAddressThatCannotBePaid() {
    const { store, settings } = open(SAVED);
    for (const [address, code] of [
        ['not-an-address', 'INVALID_WALLET'],
        [`${WALLET.slice(0, -1)}b`, 'INVALID_WALLET'], // one wrong character: the checksum fails
        ['tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', 'INVALID_WALLET'], // testnet
        ['bc1pfeessrawgf', 'UNSUPPORTED_WALLET'], // well-formed, but nobody owns it
    ]) {
        assert.deepStrictEqual(settings.save({ ...SAVED, walletAddress: address, cpuLimit: 99 }),
            { ok: false, errors: { walletAddress: code } }, address);
        assert.deepStrictEqual(settings.getConfig(), { ...SAVED }, 'nothing of a refused save is applied');
    }
    assert.deepStrictEqual(store.writes, [], 'and nothing is written');
}

function appliesWhatCouldNotBeWritten() {
    const { store, settings } = open(SAVED);
    store.failing = true;
    const result = settings.save({ ...SAVED, cpuLimit: 80 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.persisted, false, 'the caller can tell the user');
    assert.deepStrictEqual(result.changed, ['cpuLimit']);
    assert.strictEqual(settings.getConfig().cpuLimit, 80, 'the new settings apply until the app closes');
    assert.strictEqual(store.data.config.cpuLimit, 30);
    // A first run on a disk that cannot be written still starts.
    assert.deepStrictEqual(open(undefined, { failing: true }).settings.getConfig(), { ...DEFAULT_CONFIG });
}

function theLanguageFollowsTheSettings() {
    const system = (systemLocale, language) => createSettings({ store: memoryStore({ ...SAVED, language }), systemLocale });
    assert.strictEqual(system('zh-TW', 'auto').getLocale(), 'zh-TW');
    assert.strictEqual(system('zh-TW', 'en').getLocale(), 'en', 'the setting wins over the system');
    assert.strictEqual(system('en-US', 'zh-TW').getLocale(), 'zh-TW');
    assert.strictEqual(system('de-DE', 'auto').getLocale(), 'en');
    assert.strictEqual(system(undefined, 'auto').getLocale(), 'en');

    const settings = system('zh-TW', 'auto');
    const { t } = settings; // kept by the tray and the notifier for the whole run
    assert.strictEqual(t('tray.quit'), '結束 Moonshot Miner');
    assert.strictEqual(settings.uiStrings()['tray.quit'], undefined, 'the page gets only its own texts');
    const before = settings.uiStrings();
    settings.save({ language: 'en' });
    assert.strictEqual(settings.getLocale(), 'en');
    assert.strictEqual(t('tray.quit'), 'Quit Moonshot Miner', 'a kept translator follows the change');
    assert.strictEqual(t('tray.tooltip', { status: 'Idle' }), 'Moonshot Miner: Idle');
    assert.notDeepStrictEqual(settings.uiStrings(), before);
    settings.save({ language: 'auto' });
    assert.strictEqual(t('tray.quit'), '結束 Moonshot Miner', 'back to the language of the system');
    // A refused save leaves the language alone.
    settings.save({ language: 'en', walletAddress: 'not-an-address' });
    assert.strictEqual(settings.getLocale(), 'zh-TW');
}

module.exports = function run() {
    firstRun();
    loadsWhatWasStored();
    upgradesSettingsOfVersion11();
    repairsDamagedSettings();
    savesAChange();
    aPartialSaveKeepsTheRest();
    refusesAnAddressThatCannotBePaid();
    appliesWhatCouldNotBeWritten();
    theLanguageFollowsTheSettings();
    process.stdout.write('  settings: first run, 1.1.x upgrade, merge-on-save, refused addresses, unwritable disk, language\n');
};
