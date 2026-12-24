const assert = require('assert');
const {
    DEFAULT_CONFIG,
    LANGUAGES,
    clampCpuLimit,
    legacyIntensityToCpuLimit,
    sanitizeConfig,
    validateConfig,
    startBlocker,
} = require('../lib/config-validation');

const P2PKH = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const BECH32 = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';
const TAPROOT = 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0';
// Well-formed (BIP350 says wallets must accept them) but nobody owns them:
// pay-to-anchor, and a witness version that has no spending rules yet.
const ANYONE_CAN_SPEND = ['bc1pfeessrawgf', 'bc1zw508d6qejxtdg4y5r3zarvaryvaxxpcs'];

module.exports = function run() {
    // clampCpuLimit: integer percent of one core, 1 to 100, default 50.
    assert.strictEqual(clampCpuLimit(100), 100);
    assert.strictEqual(clampCpuLimit(1), 1);
    assert.strictEqual(clampCpuLimit(0), 1, 'zero would mean "never mine"');
    assert.strictEqual(clampCpuLimit(-5), 1);
    assert.strictEqual(clampCpuLimit(99999), 100);
    assert.strictEqual(clampCpuLimit('25'), 25, 'numeric string');
    assert.strictEqual(clampCpuLimit(12.7), 13, 'rounds');
    for (const bad of [NaN, 'abc', '', '  ', null, undefined, {}, Infinity]) {
        assert.strictEqual(clampCpuLimit(bad), 50, `default for ${String(bad)}`);
    }

    // legacyIntensityToCpuLimit: the old pause (ms) becomes the load it produced.
    assert.strictEqual(legacyIntensityToCpuLimit(0), 100, 'no pause was full speed');
    assert.strictEqual(legacyIntensityToCpuLimit(100), 50, 'the old default');
    assert.strictEqual(legacyIntensityToCpuLimit(1000), 9, 'the old minimum');
    assert.strictEqual(legacyIntensityToCpuLimit(300), 25);
    assert.strictEqual(legacyIntensityToCpuLimit(99999), 9, 'out-of-range pauses are clamped first');
    assert.strictEqual(legacyIntensityToCpuLimit(-10), 100);
    assert.strictEqual(legacyIntensityToCpuLimit('abc'), 50);
    assert.strictEqual(legacyIntensityToCpuLimit(null), 50);

    // sanitizeConfig whitelists keys and coerces types.
    const out = sanitizeConfig({
        walletAddress: `  ${P2PKH}  `,
        cpuLimit: '30',
        minimalMode: 1,
        evil: 'dropme',
        autoStart: undefined,
        openAtLogin: 'yes',
        notifyShares: 0,
        language: 'zh-TW',
    });
    assert.deepStrictEqual(out, {
        walletAddress: P2PKH,
        cpuLimit: 30,
        minimalMode: true,
        autoStart: false,
        openAtLogin: true,
        notifyShares: false,
        language: 'zh-TW',
    });
    assert.ok(!('evil' in out), 'unknown keys dropped');

    // Non-object input -> the documented defaults.
    for (const bad of [null, undefined, 'text', 42, [], true]) {
        assert.deepStrictEqual(sanitizeConfig(bad), { ...DEFAULT_CONFIG }, JSON.stringify(bad));
    }
    assert.deepStrictEqual({ ...DEFAULT_CONFIG }, {
        walletAddress: '',
        cpuLimit: 50,
        minimalMode: false,
        autoStart: false,
        openAtLogin: false,
        notifyShares: true,
        language: 'auto',
    });
    assert.ok(Object.isFrozen(DEFAULT_CONFIG), 'defaults cannot be changed by accident');

    // A config written by 1.1.x (electron-store) is migrated, not reset.
    const migrated = sanitizeConfig({
        walletAddress: BECH32, intensity: 1000, minimalMode: false, autoStart: true, openAtLogin: true,
    });
    assert.deepStrictEqual(migrated, {
        walletAddress: BECH32,
        cpuLimit: 9,
        minimalMode: false,
        autoStart: true,
        openAtLogin: true,
        notifyShares: true,
        language: 'auto',
    });
    assert.ok(!('intensity' in migrated));
    assert.strictEqual(sanitizeConfig({ intensity: 1000, cpuLimit: 80 }).cpuLimit, 80, 'the new key wins');
    assert.strictEqual(sanitizeConfig(migrated).cpuLimit, 9, 'sanitizing twice changes nothing');

    // Address handling: normalized, bounded, never validated away.
    assert.strictEqual(sanitizeConfig({ walletAddress: BECH32.toUpperCase() }).walletAddress, BECH32,
        'an all-uppercase bech32 address (QR codes) is stored in lower case');
    assert.strictEqual(sanitizeConfig({ walletAddress: 'typo' }).walletAddress, 'typo',
        'an invalid address is kept so the user can see and fix it');
    assert.strictEqual(sanitizeConfig({ walletAddress: 'x'.repeat(5000) }).walletAddress.length, 120);
    assert.strictEqual(sanitizeConfig({ walletAddress: 12345 }).walletAddress, '');
    for (const language of ['fr', '', null, 5, 'EN', 'zh-tw']) {
        assert.strictEqual(sanitizeConfig({ language }).language, 'auto', String(language));
    }
    assert.deepStrictEqual([...LANGUAGES], ['auto', 'en', 'zh-TW']);

    // validateConfig: empty is allowed, a wrong address is not.
    assert.deepStrictEqual(validateConfig(sanitizeConfig({})), { ok: true, errors: {} });
    assert.deepStrictEqual(validateConfig({ walletAddress: P2PKH }), { ok: true, errors: {} });
    assert.deepStrictEqual(validateConfig({ walletAddress: BECH32 }), { ok: true, errors: {} });
    assert.deepStrictEqual(validateConfig({ walletAddress: 'typo' }),
        { ok: false, errors: { walletAddress: 'INVALID_WALLET' } });
    assert.deepStrictEqual(validateConfig({ walletAddress: `${P2PKH.slice(0, -1)}b` }),
        { ok: false, errors: { walletAddress: 'INVALID_WALLET' } }, 'one wrong character fails the checksum');
    assert.deepStrictEqual(validateConfig(null), { ok: true, errors: {} });
    assert.deepStrictEqual(validateConfig({ walletAddress: TAPROOT }), { ok: true, errors: {} });
    for (const address of ANYONE_CAN_SPEND) {
        assert.deepStrictEqual(validateConfig({ walletAddress: address }),
            { ok: false, errors: { walletAddress: 'UNSUPPORTED_WALLET' } }, address);
        assert.strictEqual(startBlocker({ walletAddress: address }), 'UNSUPPORTED_WALLET', address);
    }

    // startBlocker: why mining cannot start.
    assert.strictEqual(startBlocker({ walletAddress: '' }), 'NO_WALLET');
    assert.strictEqual(startBlocker({}), 'NO_WALLET');
    assert.strictEqual(startBlocker(null), 'NO_WALLET');
    assert.strictEqual(startBlocker({ walletAddress: 'typo' }), 'INVALID_WALLET');
    assert.strictEqual(startBlocker({ walletAddress: 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn' }), 'INVALID_WALLET',
        'a testnet address cannot be paid on mainnet');
    assert.strictEqual(startBlocker({ walletAddress: P2PKH }), null);
    assert.strictEqual(startBlocker({ walletAddress: BECH32 }), null);
    assert.strictEqual(startBlocker({ walletAddress: TAPROOT }), null);
    assert.strictEqual(startBlocker({ walletAddress: 12345 }), 'NO_WALLET', 'not a string: treated as missing');

    process.stdout.write('  config-validation: CPU limit, legacy migration, sanitize whitelist and address checks passed\n');
};
