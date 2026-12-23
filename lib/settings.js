// The user's settings and the language that follows from them: loaded once,
// checked on every change, written through the store. No Electron.

const { DEFAULT_CONFIG, sanitizeConfig, validateConfig } = require('./config-validation');
const { resolveLocale, createTranslator, uiStrings } = require('./i18n');

const CONFIG_KEY = 'config';

// The part of a save request that says something: its own keys with a value.
function givenValues(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
}

/**
 * @param {object} deps
 * @param {{ get: (key: string) => unknown, set: (key: string, value: unknown) => boolean }} deps.store
 * @param {string} deps.systemLocale      for example 'zh-TW' (app.getLocale())
 * @param {string} [deps.defaultWallet]   address used on the very first run (development only)
 * @returns {{
 *   getConfig: () => typeof DEFAULT_CONFIG,
 *   getLocale: () => 'en'|'zh-TW',
 *   t: (key: string, params?: object) => string,
 *   uiStrings: () => Record<string, string>,
 *   save: (raw: unknown) => { ok: false, errors: object }
 *                         | { ok: true, config: object, changed: string[], persisted: boolean },
 * }}
 */
function createSettings({ store, systemLocale, defaultWallet = '' }) {
    function load() {
        const stored = store.get(CONFIG_KEY);
        const config = sanitizeConfig(stored === undefined ? { ...DEFAULT_CONFIG, walletAddress: defaultWallet } : stored);
        // Write back what sanitizing changed: a first run, or settings saved by
        // an older version (see legacyIntensityToCpuLimit).
        if (JSON.stringify(config) !== JSON.stringify(stored)) store.set(CONFIG_KEY, config);
        return Object.freeze(config);
    }

    let config = load();
    let locale = resolveLocale(config.language, systemLocale);
    let translate = createTranslator(locale);

    return {
        getConfig: () => config,
        getLocale: () => locale,
        // A wrapper, not the translator itself: callers that keep `t` must
        // still follow a later change of language.
        t: (key, params) => translate(key, params),
        uiStrings: () => uiStrings(locale),
        /**
         * Validate and store new settings. They are merged over the current
         * ones, so a caller that sends only part of the form, or nothing
         * usable, can never wipe the wallet address.
         * `changed` lists the keys whose value differs from before;
         * `persisted` is false when the file could not be written (the new
         * settings then apply until the app closes).
         */
        save(raw) {
            const next = Object.freeze(sanitizeConfig({ ...config, ...givenValues(raw) }));
            const check = validateConfig(next);
            if (!check.ok) return { ok: false, errors: check.errors };
            const changed = Object.keys(next).filter((key) => next[key] !== config[key]);
            const persisted = store.set(CONFIG_KEY, next);
            config = next;
            locale = resolveLocale(config.language, systemLocale);
            translate = createTranslator(locale);
            return { ok: true, config, changed, persisted };
        },
    };
}

module.exports = { CONFIG_KEY, createSettings };
