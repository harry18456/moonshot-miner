// Pure config validation/sanitization for the save-config IPC boundary.
// Kept free of Electron so it can be unit-tested in plain Node, and shared by
// the main process and the worker so limits and defaults exist in one place.

const { isValidBtcAddress, isPayoutAddress, normalizeAddress } = require('./btc-address');

const MIN_CPU_LIMIT = 1;
const MAX_CPU_LIMIT = 100;
const DEFAULT_CPU_LIMIT = 50;
const MAX_ADDRESS_LENGTH = 120;
const LANGUAGES = Object.freeze(['auto', 'en', 'zh-TW']);

// Versions up to 1.1.x stored `intensity`: a fixed pause in milliseconds after
// each burst of 10,000 hashes. Such a burst took about 100 ms, so this is the
// duty cycle those settings really produced.
const LEGACY_BURST_MS = 100;
const LEGACY_MAX_SLEEP_MS = 1000;

const DEFAULT_CONFIG = Object.freeze({
    walletAddress: '',
    cpuLimit: DEFAULT_CPU_LIMIT,
    minimalMode: false,
    autoStart: false,
    openAtLogin: false,
    notifyShares: true,
    language: 'auto',
});

/**
 * Coerce the CPU limit (percent of one core) to an integer from 1 to 100.
 * @param {unknown} value
 * @returns {number} the default (50) when the value is not numeric
 */
function clampCpuLimit(value) {
    const n = typeof value === 'string' && value.trim() === '' ? NaN : Number(value);
    if (value === null || !Number.isFinite(n)) return DEFAULT_CPU_LIMIT;
    return Math.min(MAX_CPU_LIMIT, Math.max(MIN_CPU_LIMIT, Math.round(n)));
}

/**
 * Convert the old `intensity` setting (pause in ms, 0 to 1000) to a CPU limit
 * that keeps the same processor load.
 * @param {unknown} intensity
 * @returns {number} percent of one core, 1 to 100
 */
function legacyIntensityToCpuLimit(intensity) {
    const n = Number(intensity);
    if (intensity === null || !Number.isFinite(n)) return DEFAULT_CPU_LIMIT;
    const sleepMs = Math.min(LEGACY_MAX_SLEEP_MS, Math.max(0, n));
    return clampCpuLimit(100 * LEGACY_BURST_MS / (LEGACY_BURST_MS + sleepMs));
}

function pickCpuLimit(cfg) {
    if (cfg.cpuLimit !== undefined) return clampCpuLimit(cfg.cpuLimit);
    if (cfg.intensity !== undefined) return legacyIntensityToCpuLimit(cfg.intensity);
    return DEFAULT_CPU_LIMIT;
}

/**
 * Whitelist and coerce a raw config (from IPC or from disk) into the known-good
 * shape, so unknown keys and wrong types never reach the store or the worker.
 * Also migrates configs written by older versions.
 * @param {unknown} raw
 * @returns {typeof DEFAULT_CONFIG}
 */
function sanitizeConfig(raw) {
    const cfg = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    return {
        walletAddress: normalizeAddress(cfg.walletAddress).slice(0, MAX_ADDRESS_LENGTH),
        cpuLimit: pickCpuLimit(cfg),
        minimalMode: !!cfg.minimalMode,
        autoStart: !!cfg.autoStart,
        openAtLogin: !!cfg.openAtLogin,
        notifyShares: cfg.notifyShares === undefined ? true : !!cfg.notifyShares,
        language: LANGUAGES.includes(cfg.language) ? cfg.language : 'auto',
    };
}

/**
 * What is wrong with a non-empty wallet address, if anything.
 * @param {string} address
 * @returns {'INVALID_WALLET'|'UNSUPPORTED_WALLET'|null}
 */
function addressProblem(address) {
    // Not an address at all: a typo, another network, a private key...
    if (!isValidBtcAddress(address)) return 'INVALID_WALLET';
    // Well-formed, but of a kind nobody owns (see isPayoutAddress).
    return isPayoutAddress(address) ? null : 'UNSUPPORTED_WALLET';
}

/**
 * Check a sanitized config before it is saved.
 * An empty address is allowed (the other settings can still be saved); a
 * non-empty one must be a real mainnet address, because a typo here would
 * send a won block to nobody.
 * @param {{ walletAddress: string }} config
 * @returns {{ ok: boolean, errors: { walletAddress?: 'INVALID_WALLET'|'UNSUPPORTED_WALLET' } }}
 */
function validateConfig(config) {
    const address = config && typeof config.walletAddress === 'string' ? config.walletAddress : '';
    const problem = address ? addressProblem(address) : null;
    return problem ? { ok: false, errors: { walletAddress: problem } } : { ok: true, errors: {} };
}

/**
 * Why mining cannot start with this config, if it cannot.
 * @param {{ walletAddress: string }} config
 * @returns {'NO_WALLET'|'INVALID_WALLET'|'UNSUPPORTED_WALLET'|null}
 */
function startBlocker(config) {
    const address = config && typeof config.walletAddress === 'string' ? config.walletAddress : '';
    return address ? addressProblem(address) : 'NO_WALLET';
}

module.exports = {
    MIN_CPU_LIMIT,
    MAX_CPU_LIMIT,
    DEFAULT_CPU_LIMIT,
    LANGUAGES,
    DEFAULT_CONFIG,
    clampCpuLimit,
    legacyIntensityToCpuLimit,
    sanitizeConfig,
    validateConfig,
    startBlocker,
};
