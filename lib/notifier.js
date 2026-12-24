// Decides which share events become a desktop notification and what it says.
// Pure policy: the caller supplies `show`, which talks to the OS.
//
// A notification is all this app's own words. What the pool said about a share
// is in the log: on a plaintext connection, anybody on the network path could
// have written it.

const { formatRejection } = require('./i18n');

// One accepted (or rejected) share at most this often. At CPU difficulty a
// share comes every few hours or days, but a pool can lower the difficulty,
// and a burst of toasts helps nobody.
const DEFAULT_COOLDOWN_MS = 30000;
// What the pool can answer to a possible block; each has its own text.
const BLOCK_KINDS = Object.freeze(['submitted', 'accepted', 'rejected', 'unknown']);

/**
 * @param {object} deps
 * @param {(notification: { kind: string, title: string, body: string }) => void} deps.show
 * @param {() => (key: string, params?: object) => string} deps.getTranslator  current language
 * @param {() => boolean} deps.isEnabled   the user's "notify me about shares" setting
 * @param {() => number} [deps.now]
 * @param {number} [deps.cooldownMs]
 * @returns {{ onShare(event: { kind: string, code?: number|null, blockCandidate?: boolean }): void }}
 *   `code` is the pool's code for a refusal
 */
function createNotifier({ show, getTranslator, isEnabled, now = Date.now, cooldownMs = DEFAULT_COOLDOWN_MS }) {
    let lastShown = {};

    function blockNotification(event, t) {
        if (!BLOCK_KINDS.includes(event.kind)) return null;
        return {
            kind: `block_${event.kind}`,
            title: t('notify.block.title'),
            body: t(`notify.block.${event.kind}`, { reason: formatRejection(event.code, t) }),
        };
    }

    function shareNotification(event, t) {
        if (event.kind !== 'accepted' && event.kind !== 'rejected') return null;
        if (!isEnabled()) return null;
        const time = now();
        const since = time - lastShown[event.kind];
        // A negative time means the clock was set back: the pause must not
        // last until the clock reaches the old moment again.
        if (Number.isFinite(since) && since >= 0 && since < cooldownMs) return null;
        lastShown = { ...lastShown, [event.kind]: time };
        return {
            kind: event.kind,
            title: t(`notify.${event.kind}.title`),
            body: t(`notify.${event.kind}.body`, { reason: formatRejection(event.code, t) }),
        };
    }

    return {
        onShare(event) {
            if (!event || typeof event.kind !== 'string') return;
            const t = getTranslator();
            // A possible block is always announced, whatever the setting says:
            // it is the one event this app exists for. Only a clear yes counts:
            // this notification must never raise a false hope.
            const notification = event.blockCandidate === true ? blockNotification(event, t) : shareNotification(event, t);
            if (notification) show(notification);
        },
    };
}

module.exports = { DEFAULT_COOLDOWN_MS, createNotifier };
