// The app's log folder, as both end-to-end runs read it (run.js for the
// development build, packaged.js for the packaged one).
const fs = require('fs');
const path = require('path');

// Any of these in the log means the app is not healthy.
const BAD_EVENTS = [
    'uncaught_exception', 'unhandled_rejection', 'startup_failed', 'child_process_gone',
    'window_load_failed', 'renderer_gone',
    'ipc_rejected', 'ipc_failed', 'ipc_check_failed',
    'config_load_failed', 'state_load_failed',
    'worker_start_failed', 'worker_error', 'worker_exit', 'state_listener_failed', 'share_listener_failed',
    'tray_icon_unreadable',
    // A Linux desktop may have no tray at all; the app then shows its window instead.
    ...(process.platform === 'linux' ? [] : ['tray_failed']),
];

/**
 * @param {string} userData  the app's data folder
 * @returns {{ text: string, entries: object[] }} every log line, oldest first
 */
function readLog(userData) {
    const dir = path.join(userData, 'logs');
    if (!fs.existsSync(dir)) return { text: '', entries: [] };
    // moonshot.log is the current file; moonshot.log.1, moonshot.log.2 are older.
    const files = fs.readdirSync(dir).filter((file) => file.startsWith('moonshot.log')).sort().reverse();
    const text = files.map((file) => fs.readFileSync(path.join(dir, file), 'utf8')).join('');
    return { text, entries: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
}

// The page took longer than the app waits for it before it shows a window
// (READY_TIMEOUT_MS in lib/status-window.js). On a slow computer that is no
// failure, as long as the page came in the end.
const LATE_PAGE = 'window_not_ready';

/**
 * The entries that report a failure.
 * @param {object[]} entries
 * @param {{ starting?: boolean }} [options] `starting`: the app is still coming up, so a page that is late may yet come
 * @returns {object[]}
 */
function failures(entries, { starting = false } = {}) {
    const pageCameAfter = (index) => entries.slice(index + 1).some((entry) => entry.event === 'window_ready');
    return entries.filter((entry, index) => BAD_EVENTS.includes(entry.event)
        || (entry.event === LATE_PAGE && !starting && !pageCameAfter(index)));
}

module.exports = { BAD_EVENTS, LATE_PAGE, readLog, failures };
