// User-facing text in English and Traditional Chinese, plus the formatters
// that go with it. No Electron: the caller passes the system locale in.
//
// Every string a person can read (window, tray, notifications, dialogs) comes
// from here, so wording is reviewed in one place and both languages stay in step.

const DEFAULT_LOCALE = 'en';

const en = {
    'ui.speed': 'Speed',
    'ui.start': 'Start mining',
    'ui.stop': 'Stop',
    'ui.settings': 'Settings',
    'ui.hide': 'Hide to tray',
    'ui.wallet.label': 'Your Bitcoin address (a block reward would be paid here)',
    'ui.wallet.placeholder': 'bc1q..., 1... or 3...',
    'ui.cpu.label': 'CPU usage: {percent}% of one core',
    'ui.cpu.hint': 'Higher is faster. It also uses more power and makes more heat.',
    'ui.minimal': 'Minimal mode (show the status only)',
    'ui.autoStart': 'Start mining when the app opens',
    'ui.openAtLogin': 'Open the app when I sign in',
    'ui.notifyShares': 'Notify me when the pool answers a share',
    'ui.language': 'Language',
    'ui.language.auto': 'Same as system',
    'ui.save': 'Save and apply',
    'ui.saved': 'Saved',
    'ui.saveFailed': 'The settings could not be saved.',
    'ui.openLogs': 'Open log folder',
    'ui.quit': 'Quit Moonshot Miner',
    'ui.version': 'Version {version}',

    'status.IDLE': 'Idle',
    'status.CONNECTING': 'Connecting',
    'status.MINING': 'Mining',
    'status.ERROR': 'Error',
    'status.share.submitted': 'Share sent',
    'status.share.accepted': 'Accepted',
    'status.share.rejected': 'Rejected',

    'detail.idle': 'Not mining.',
    'detail.noWallet': 'Open Settings and enter your Bitcoin address to start.',
    'detail.connecting': 'Connecting to the pool...',
    'detail.connected': 'Connected. Signing in...',
    'detail.authorized': 'Signed in. Waiting for work from the pool...',
    'detail.reconnecting': 'Connection lost. Trying again in {seconds} s.',
    'detail.restarting': 'The miner stopped unexpectedly. Restarting in {seconds} s.',
    'detail.retrying': 'Trying again in {wait}.',
    'detail.stalled': 'Waiting for work that can be mined.',
    'detail.mining': 'Mining at difficulty {difficulty}.',
    'detail.mining.estimate': 'Mining at difficulty {difficulty}. About one share every {interval} at this speed.',
    'detail.notice': 'Pool message: {message}',

    'error.NO_WALLET': 'Enter your Bitcoin address first.',
    'error.INVALID_WALLET': 'This is not a valid Bitcoin address. Check it for typing mistakes.',
    'error.UNSUPPORTED_WALLET': 'This kind of Bitcoin address cannot be used here. Use one that starts with 1, 3, bc1q or bc1p.',
    'error.AUTH_FAILED': 'The pool did not accept your address.',
    'error.SOCKET': 'Network problem: {message}',
    'error.POOL_SILENT': 'The pool stopped answering.',
    'error.HANDSHAKE_TIMEOUT': 'The pool did not answer the sign-in.',
    'error.SUBSCRIBE_FAILED': 'The pool refused the connection.',
    'error.PAYOUT_MISMATCH': 'Refused work that does not pay your address ({percent}% instead of about 98%).',
    'error.BAD_JOB': 'Refused malformed work from the pool.',
    'error.BAD_COINBASE': 'Refused work from the pool that could not be checked.',
    'error.PROTOCOL': 'The pool sent data this miner does not understand.',
    'error.OVERSIZED_MESSAGE': 'The pool sent data this miner does not understand.',
    'error.POOL_FLOOD': 'The pool sent too many messages.',
    'error.INTERNAL': 'Internal error. See the log folder.',
    'error.WORKER_CRASHED': 'The miner stopped unexpectedly several times. See the log folder.',
    'error.WORKER_START_FAILED': 'The miner could not start: {message}',
    'error.SAVE_FAILED': 'The settings could not be written to disk. They apply until the app closes.',
    'error.LOGIN_ITEM_FAILED': 'The app could not be set to open at sign-in. See the log folder.',
    'error.UNKNOWN': 'Error {code}. See the log folder.',

    'share.counts': 'Accepted {accepted} · Rejected {rejected}',
    'share.none': 'No share answered yet.',
    'share.none.session': 'No share answered since the app started.',
    'share.last.submitted': 'Share sent. Waiting for the pool...',
    'share.last.accepted': 'Last share: accepted, {time}',
    'share.last.rejected': 'Last share: rejected ({reason}), {time}',
    'share.last.unknown': 'Last share: no answer from the pool, {time}',

    // Why the pool refused a share, by the pool's code (see formatRejection).
    'reject.21': 'the work was out of date',
    'reject.22': 'it was sent twice',
    'reject.23': 'it was below the pool\'s difficulty',
    'reject.24': 'the miner was not signed in',
    'reject.25': 'the miner was not signed in',
    'reject.other': 'the log has the pool\'s reason',

    'notify.accepted.title': 'Share accepted',
    'notify.accepted.body': 'The pool accepted a share from this computer, so mining works. A share is not a block: nothing was paid.',
    'notify.rejected.title': 'Share rejected',
    'notify.rejected.body': 'The pool rejected a share ({reason}). A rejection now and then is normal.',
    'notify.block.title': 'Possible block found',
    'notify.block.submitted': 'This computer found a hash that meets the network target and sent it to the pool. Waiting for the answer...',
    'notify.block.accepted': 'The pool accepted a block candidate from this computer. Look up your address in a block explorer to confirm the reward.',
    'notify.block.rejected': 'The pool rejected a block candidate ({reason}).',
    'notify.block.unknown': 'The pool did not answer a block candidate. Look up your address in a block explorer.',

    'tray.show': 'Show window',
    'tray.hide': 'Hide window',
    'tray.start': 'Start mining',
    'tray.stop': 'Stop mining',
    'tray.logs': 'Open log folder',
    'tray.quit': 'Quit Moonshot Miner',
    'tray.tooltip': 'Moonshot Miner: {status}',
    'tray.tooltip.rate': 'Moonshot Miner: {status}, {hashrate}',

    'dialog.configCorrupt': 'The saved settings could not be read and were reset.\nThe old file was kept here:\n{path}',
    'dialog.configUnreadable': 'The saved settings could not be read. The app is running with default settings.',

    // How sentences are ended and put one after the other on a line.
    'text.stop': '.',
    'text.gap': ' ',

    'unit.second.one': '{n} second',
    'unit.second.other': '{n} seconds',
    'unit.second.short': '{n} s',
    'unit.minute.one': '{n} minute',
    'unit.minute.other': '{n} minutes',
    'unit.hour.one': '{n} hour',
    'unit.hour.other': '{n} hours',
    'unit.day.one': '{n} day',
    'unit.day.other': '{n} days',
    'unit.year.one': '{n} year',
    'unit.year.other': '{n} years',
};

const zhTW = {
    'ui.speed': '算力',
    'ui.start': '開始挖礦',
    'ui.stop': '停止',
    'ui.settings': '設定',
    'ui.hide': '隱藏到系統匣',
    'ui.wallet.label': '你的比特幣地址（挖到區塊時，獎金會付到這裡）',
    'ui.wallet.placeholder': 'bc1q...、1... 或 3...',
    'ui.cpu.label': 'CPU 使用量：1 個核心的 {percent}%',
    'ui.cpu.hint': '數字越大，挖得越快，也越耗電、越熱。',
    'ui.minimal': '精簡模式（只顯示狀態）',
    'ui.autoStart': '開啟 App 時自動開始挖礦',
    'ui.openAtLogin': '登入電腦時自動開啟 App',
    'ui.notifyShares': '礦池回覆 share 時通知我',
    'ui.language': '語言',
    'ui.language.auto': '跟隨系統',
    'ui.save': '儲存並套用',
    'ui.saved': '已儲存',
    'ui.saveFailed': '設定無法儲存。',
    'ui.openLogs': '開啟紀錄資料夾',
    'ui.quit': '結束 Moonshot Miner',
    'ui.version': '版本 {version}',

    'status.IDLE': '未啟動',
    'status.CONNECTING': '連線中',
    'status.MINING': '挖礦中',
    'status.ERROR': '錯誤',
    'status.share.submitted': '已送出',
    'status.share.accepted': '已接受',
    'status.share.rejected': '被拒絕',

    'detail.idle': '目前沒有在挖礦。',
    'detail.noWallet': '請開啟設定，輸入你的比特幣地址後再開始。',
    'detail.connecting': '正在連線到礦池...',
    'detail.connected': '已連線，正在登入...',
    'detail.authorized': '已登入，等待礦池派工作...',
    'detail.reconnecting': '連線中斷，{seconds} 秒後重試。',
    'detail.restarting': '礦工意外停止，{seconds} 秒後重新啟動。',
    'detail.retrying': '{wait}後再試一次。',
    'detail.stalled': '正在等可以挖的工作。',
    'detail.mining': '挖礦中，難度 {difficulty}。',
    'detail.mining.estimate': '挖礦中，難度 {difficulty}。照這個速度，平均每 {interval}找到 1 個 share。',
    'detail.notice': '礦池訊息：{message}',

    'error.NO_WALLET': '請先輸入比特幣地址。',
    'error.INVALID_WALLET': '這不是有效的比特幣地址，請檢查有沒有打錯。',
    'error.UNSUPPORTED_WALLET': '這裡不能使用這種比特幣地址。請改用 1、3、bc1q 或 bc1p 開頭的地址。',
    'error.AUTH_FAILED': '礦池沒有接受你的地址。',
    'error.SOCKET': '網路問題：{message}',
    'error.POOL_SILENT': '礦池沒有回應。',
    'error.HANDSHAKE_TIMEOUT': '礦池沒有回應登入。',
    'error.SUBSCRIBE_FAILED': '礦池拒絕連線。',
    'error.PAYOUT_MISMATCH': '已拒絕不付款到你地址的工作（只有 {percent}%，正常約 98%）。',
    'error.BAD_JOB': '已拒絕礦池送來的異常工作。',
    'error.BAD_COINBASE': '已拒絕礦池送來、無法檢查的工作。',
    'error.PROTOCOL': '礦池送來無法辨識的資料。',
    'error.OVERSIZED_MESSAGE': '礦池送來無法辨識的資料。',
    'error.POOL_FLOOD': '礦池送來太多訊息。',
    'error.INTERNAL': '內部錯誤，請查看紀錄資料夾。',
    'error.WORKER_CRASHED': '礦工連續意外停止，請查看紀錄資料夾。',
    'error.WORKER_START_FAILED': '礦工無法啟動：{message}',
    'error.SAVE_FAILED': '設定無法寫入磁碟。新設定只會用到 App 關閉為止。',
    'error.LOGIN_ITEM_FAILED': '無法設定登入時自動開啟。請查看紀錄資料夾。',
    'error.UNKNOWN': '錯誤 {code}，請查看紀錄資料夾。',

    'share.counts': '已接受 {accepted} · 被拒絕 {rejected}',
    'share.none': '還沒有收到 share 的回覆。',
    'share.none.session': '這次啟動後還沒有收到 share 的回覆。',
    'share.last.submitted': '已送出 share，等待礦池回覆...',
    'share.last.accepted': '上一個 share：已接受，{time}',
    'share.last.rejected': '上一個 share：被拒絕（{reason}），{time}',
    'share.last.unknown': '上一個 share：礦池沒有回覆，{time}',

    'reject.21': '工作已過期',
    'reject.22': '重複送出',
    'reject.23': '未達礦池要求的難度',
    'reject.24': '礦工尚未登入',
    'reject.25': '礦工尚未登入',
    'reject.other': '原因見紀錄檔',

    'notify.accepted.title': 'share 已被接受',
    'notify.accepted.body': '礦池接受了這台電腦送出的 share，代表挖礦運作正常。share 不是區塊，所以沒有獎金。',
    'notify.rejected.title': 'share 被拒絕',
    'notify.rejected.body': '礦池拒絕了 1 個 share（{reason}）。偶爾發生屬於正常。',
    'notify.block.title': '可能挖到區塊了',
    'notify.block.submitted': '這台電腦找到符合全網難度的雜湊值，已送給礦池，等待回覆...',
    'notify.block.accepted': '礦池接受了這台電腦找到的區塊候選。請到區塊瀏覽器查你的地址，確認獎金。',
    'notify.block.rejected': '礦池拒絕了區塊候選（{reason}）。',
    'notify.block.unknown': '礦池沒有回覆區塊候選。請到區塊瀏覽器查你的地址。',

    'tray.show': '顯示視窗',
    'tray.hide': '隱藏視窗',
    'tray.start': '開始挖礦',
    'tray.stop': '停止挖礦',
    'tray.logs': '開啟紀錄資料夾',
    'tray.quit': '結束 Moonshot Miner',
    'tray.tooltip': 'Moonshot Miner：{status}',
    'tray.tooltip.rate': 'Moonshot Miner：{status}，{hashrate}',

    'dialog.configCorrupt': '無法讀取已儲存的設定，已重設為預設值。\n舊檔案保留在：\n{path}',
    'dialog.configUnreadable': '無法讀取已儲存的設定。App 目前使用預設值執行。',

    'text.stop': '。',
    'text.gap': '',

    'unit.second.one': '{n} 秒',
    'unit.second.other': '{n} 秒',
    'unit.second.short': '{n} 秒',
    'unit.minute.one': '{n} 分鐘',
    'unit.minute.other': '{n} 分鐘',
    'unit.hour.one': '{n} 小時',
    'unit.hour.other': '{n} 小時',
    'unit.day.one': '{n} 天',
    'unit.day.other': '{n} 天',
    'unit.year.one': '{n} 年',
    'unit.year.other': '{n} 年',
};

const CATALOGS = Object.freeze({ en: Object.freeze(en), 'zh-TW': Object.freeze(zhTW) });

/**
 * Pick the catalog for a language preference.
 * @param {unknown} preference   'auto', 'en' or 'zh-TW' (the config value)
 * @param {unknown} systemLocale e.g. 'zh-TW', 'en-US' (app.getLocale())
 * @returns {'en'|'zh-TW'}
 */
function resolveLocale(preference, systemLocale) {
    if (typeof preference === 'string' && Object.hasOwn(CATALOGS, preference)) return preference;
    // Any Chinese locale gets the Traditional Chinese text: closer than English.
    return typeof systemLocale === 'string' && /^zh(?:[-_]|$)/i.test(systemLocale) ? 'zh-TW' : DEFAULT_LOCALE;
}

function fill(template, params) {
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.hasOwn(params, name) && params[name] !== undefined && params[name] !== null ? String(params[name]) : match
    ));
}

/**
 * @param {'en'|'zh-TW'} locale
 * @returns {(key: string, params?: object) => string} falls back to English, then to the key itself
 */
function createTranslator(locale) {
    const catalog = Object.hasOwn(CATALOGS, locale) ? CATALOGS[locale] : CATALOGS[DEFAULT_LOCALE];
    return function t(key, params) {
        const template = Object.hasOwn(catalog, key) ? catalog[key]
            : (Object.hasOwn(CATALOGS[DEFAULT_LOCALE], key) ? CATALOGS[DEFAULT_LOCALE][key] : key);
        return fill(template, params);
    };
}

/**
 * The strings the renderer needs for its static labels (keys starting with `ui.`).
 * @param {'en'|'zh-TW'} locale
 * @returns {Record<string, string>}
 */
function uiStrings(locale) {
    const t = createTranslator(locale);
    return Object.fromEntries(Object.keys(CATALOGS[DEFAULT_LOCALE])
        .filter((key) => key.startsWith('ui.'))
        .map((key) => [key, t(key)]));
}

/**
 * @param {number} hashesPerSecond
 * @returns {string} for example '0 H/s', '950 H/s', '27.1 kH/s', '1.25 MH/s'
 */
function formatHashrate(hashesPerSecond) {
    // Rounded before the unit is chosen, so 999.6 reads '1.0 kH/s', not '1000 H/s'.
    const rate = Number.isFinite(hashesPerSecond) && hashesPerSecond > 0 ? Math.round(hashesPerSecond) : 0;
    if (rate < 1000) return `${rate} H/s`;
    if (rate < 999950) return `${(rate / 1000).toFixed(1)} kH/s`;
    return `${(rate / 1000000).toFixed(2)} MH/s`;
}

function countOf(value) {
    // One decimal below ten ("1.8 days"), whole numbers above.
    const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
    return { rounded, form: rounded === 1 ? 'one' : 'other' };
}

/**
 * A rough, readable length of time: '45 seconds', '12 minutes', '1.8 days'.
 * @param {number} seconds
 * @param {(key: string, params?: object) => string} t
 * @returns {string} '' when the input is not a positive finite number
 */
function formatDuration(seconds, t) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const steps = [['second', 1, 90], ['minute', 60, 90 * 60], ['hour', 3600, 36 * 3600], ['day', 86400, 730 * 86400]];
    const step = steps.find(([, , limit]) => seconds < limit) || ['year', 365 * 86400];
    const { rounded, form } = countOf(Math.max(seconds / step[1], step[0] === 'second' ? 1 : 0.1));
    return t(`unit.${step[0]}.${form}`, { n: rounded.toLocaleString('en-US') });
}

// A countdown says seconds up to here, and whole minutes above.
const LONGEST_WAIT_IN_SECONDS = 90;

/**
 * How long until the next attempt, for a countdown: '5 s', '90 s', '2 minutes'.
 * Rounded up, so the text never says less than is left.
 * @param {number} seconds
 * @param {(key: string, params?: object) => string} t
 * @returns {string} '1 s' when the moment is due, overdue or not known
 */
function formatWait(seconds, t) {
    const whole = Number.isFinite(seconds) ? Math.max(1, Math.ceil(seconds)) : 1;
    if (whole <= LONGEST_WAIT_IN_SECONDS) return t('unit.second.short', { n: whole });
    return t('unit.minute.other', { n: Math.ceil(whole / 60).toLocaleString('en-US') });
}

// The codes a Stratum pool gives for refusing a share that have words of
// their own here: 21 stale work, 22 duplicate, 23 low difficulty, 24 and 25
// not signed in. Any other code is "other".
const REJECT_CODES = Object.freeze([21, 22, 23, 24, 25]);

/**
 * Why a pool refused a share, in this app's words. The pool's own words can be
 * written by anybody on the network path: they go to the log, not to the screen.
 * @param {unknown} code the pool's error code
 * @param {(key: string, params?: object) => string} t
 * @returns {string}
 */
function formatRejection(code, t) {
    return t(REJECT_CODES.includes(code) ? `reject.${code}` : 'reject.other');
}

/**
 * Short local date and time, for "last share" lines.
 * @param {number} epochMs
 * @param {'en'|'zh-TW'} locale
 * @returns {string} '' when the time is not valid
 */
function formatTime(epochMs, locale) {
    if (!Number.isFinite(epochMs)) return '';
    try {
        return new Intl.DateTimeFormat(locale, {
            month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
        }).format(new Date(epochMs));
    } catch (_) {
        return new Date(epochMs).toISOString().slice(0, 16).replace('T', ' ');
    }
}

/**
 * A pool difficulty as short text: '1', '0.001', '10,000'.
 * @param {number} difficulty
 * @returns {string}
 */
function formatDifficulty(difficulty) {
    if (!Number.isFinite(difficulty) || difficulty <= 0) return '?';
    return difficulty.toLocaleString('en-US', { maximumSignificantDigits: 4 });
}

module.exports = {
    DEFAULT_LOCALE,
    CATALOGS,
    resolveLocale,
    createTranslator,
    uiStrings,
    formatHashrate,
    formatDuration,
    formatWait,
    formatRejection,
    formatTime,
    formatDifficulty,
};
