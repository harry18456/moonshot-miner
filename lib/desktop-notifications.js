// Shows desktop notifications through Electron's Notification class.
// What to say, and when, is decided in ./notifier; this file only presents.

// Notifications that were shown and may still be clicked.
const MAX_LIVE = 20;

/**
 * @param {object} deps
 * @param {Function} deps.Notification   Electron's Notification class
 * @param {string} deps.iconPath
 * @param {{ info: Function, warn: Function }} deps.logger
 * @param {() => void} deps.onClick      the user clicked a notification
 * @param {boolean} [deps.muted]         log instead of showing (automated runs)
 * @returns {{
 *   show: (notification: { kind: string, title: string, body: string }) => void,
 *   liveCount: () => number,
 * }} `liveCount` is how many shown notifications are still held (never more than MAX_LIVE)
 */
function createDesktopNotifications({ Notification, iconPath, logger, onClick, muted = false }) {
    // Electron drops the click handler of a Notification that was garbage
    // collected, so shown notifications are kept here until they are gone.
    const live = new Set();

    function present({ kind, title, body }) {
        const notification = new Notification({ title, body, icon: iconPath });
        const release = () => live.delete(notification);
        notification.on('click', () => {
            release();
            try {
                onClick();
            } catch (error) {
                logger.warn('notification_click_failed', { kind, error });
            }
        });
        notification.on('close', release);
        // Windows and macOS report a notification they could not show; Linux
        // does not. (macOS shows none for an app without a code signature.)
        notification.on('failed', (_event, error) => {
            release();
            logger.warn('notification_failed', { kind, error });
        });
        // The operating system does not always say when a notification is
        // gone, so the oldest one makes room: the app runs for weeks.
        live.add(notification);
        if (live.size > MAX_LIVE) live.delete(live.values().next().value);
        try {
            notification.show();
        } catch (error) {
            release();
            throw error;
        }
        logger.info('notification_shown', { kind });
    }

    return {
        show(notification) {
            try {
                if (muted || !Notification.isSupported()) {
                    logger.info('notification_skipped', { kind: notification.kind });
                    return;
                }
                present(notification);
            } catch (error) {
                // A notification is a courtesy: it must never break mining.
                logger.warn('notification_failed', { kind: notification && notification.kind, error });
            }
        },
        liveCount: () => live.size,
    };
}

module.exports = { MAX_LIVE, createDesktopNotifications };
