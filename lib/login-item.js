// "Open the app when I sign in", per platform. Electron covers Windows and
// macOS; on Linux the XDG autostart convention is a small .desktop file.
//
// A login launch carries HIDDEN_FLAG so the app can tell it from the user
// opening the app by hand: started at login it stays in the tray.

const path = require('path');

const HIDDEN_FLAG = '--hidden';
const DESKTOP_FILE_NAME = 'moonshot-miner.desktop';

/**
 * Quote one argument for the Exec key of a .desktop file.
 * Two escaping layers apply (Desktop Entry Specification, "The Exec key"):
 * inside the double quotes, `"`, backtick, `$` and `\` take a backslash; then
 * every backslash is doubled again because Exec is a string value; `%` starts
 * a field code and is written as `%%`.
 * @param {string} argument
 * @returns {string}
 */
function quoteDesktopExec(argument) {
    const quoted = String(argument).replace(/(["`$\\])/g, '\\$1');
    return `"${quoted.replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
}

/**
 * @param {{ name: string, execPath: string }} options
 * @returns {string} contents of the autostart .desktop file
 * @throws {Error} when the path cannot be written safely
 */
function linuxDesktopEntry({ name, execPath }) {
    // A line break in Exec would end the key and start a line of its own.
    if (/[\u0000-\u001f\u007f]/.test(String(execPath))) throw new Error('The path of the app contains a control character');
    return [
        '[Desktop Entry]',
        'Type=Application',
        `Name=${String(name).replace(/[\r\n]+/g, ' ')}`,
        `Exec=${quoteDesktopExec(execPath)} ${HIDDEN_FLAG}`,
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
    ].join('\n');
}

/**
 * @param {{ env: object, homedir: string }} options
 * @returns {string} $XDG_CONFIG_HOME/autostart/<file>, defaulting to ~/.config
 */
function linuxAutostartPath({ env, homedir }) {
    const configHome = env && typeof env.XDG_CONFIG_HOME === 'string' && path.isAbsolute(env.XDG_CONFIG_HOME)
        ? env.XDG_CONFIG_HOME
        : path.join(homedir, '.config');
    return path.join(configHome, 'autostart', DESKTOP_FILE_NAME);
}

// An AppImage runs from a temporary mount; APPIMAGE is the file to start.
function linuxTarget(env, execPath) {
    return env && typeof env.APPIMAGE === 'string' && env.APPIMAGE ? env.APPIMAGE : execPath;
}

function applyLinux(enabled, { fs, env, homedir, execPath, name }) {
    const file = linuxAutostartPath({ env, homedir });
    if (!enabled) {
        fs.rmSync(file, { force: true });
        return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, linuxDesktopEntry({ name, execPath: linuxTarget(env, execPath) }), { mode: 0o644 });
}

/**
 * Settings object for app.setLoginItemSettings().
 * On Windows the value is written to the Run registry key as a command line,
 * so a path with spaces must be quoted or Windows has to guess where the
 * program name ends.
 * @param {boolean} enabled
 * @param {string} platform  process.platform
 * @param {string} execPath
 * @returns {object}
 */
function electronLoginSettings(enabled, platform, execPath) {
    if (platform === 'win32') {
        return { openAtLogin: enabled, path: `"${execPath}"`, args: [HIDDEN_FLAG] };
    }
    return { openAtLogin: enabled };
}

/**
 * Register or remove the login item. Never throws.
 * @param {object} options
 * @param {boolean} options.enabled
 * @param {string} options.platform
 * @param {{ setLoginItemSettings: Function }} options.app   Electron's app
 * @param {object} options.fs
 * @param {object} options.env
 * @param {string} options.homedir
 * @param {string} options.execPath
 * @param {string} options.name   display name for the Linux entry
 * @returns {{ ok: boolean, error: Error|null }}
 */
function applyLoginItem({ enabled, platform, app, fs, env, homedir, execPath, name }) {
    try {
        if (platform === 'linux') applyLinux(!!enabled, { fs, env, homedir, execPath, name });
        else app.setLoginItemSettings(electronLoginSettings(!!enabled, platform, execPath));
        return { ok: true, error: null };
    } catch (error) {
        return { ok: false, error };
    }
}

/**
 * Whether the sign-in entry already starts this executable the current way.
 * Asked at startup, to repair an entry written by an older version (no
 * HIDDEN_FLAG, unquoted path) or left behind when the app was moved. An entry
 * that is current is left alone, so one the user switched off in the system's
 * own settings (Task Manager, GNOME's Startup Applications) stays off.
 * @param {object} options  as for applyLoginItem(); `app` also needs getLoginItemSettings
 * @returns {boolean} true when there is nothing to repair, or no way to tell
 */
function loginItemIsCurrent({ platform, app, fs, env, homedir, execPath, name }) {
    if (platform === 'win32') {
        try {
            const { path: command, args } = electronLoginSettings(true, platform, execPath);
            // Electron compares the registered command line with this one.
            return app.getLoginItemSettings({ path: command, args }).openAtLogin === true;
        } catch (_) {
            return true;
        }
    }
    if (platform === 'linux') {
        try {
            const wanted = linuxDesktopEntry({ name, execPath: linuxTarget(env, execPath) });
            const execLine = wanted.split('\n').find((line) => line.startsWith('Exec='));
            return fs.readFileSync(linuxAutostartPath({ env, homedir }), 'utf8').split('\n').includes(execLine);
        } catch (_) {
            return false; // no file yet (older versions never wrote one)
        }
    }
    // macOS keeps the item by app identity: there is no command line to go stale.
    return true;
}

/**
 * Whether this launch should stay in the tray.
 * @param {string[]} argv
 * @param {{ wasOpenedAtLogin?: boolean }} [loginSettings]  app.getLoginItemSettings() on macOS
 * @returns {boolean}
 */
function startedHidden(argv, loginSettings) {
    if (Array.isArray(argv) && argv.includes(HIDDEN_FLAG)) return true;
    return !!(loginSettings && loginSettings.wasOpenedAtLogin === true);
}

module.exports = {
    HIDDEN_FLAG,
    DESKTOP_FILE_NAME,
    quoteDesktopExec,
    linuxDesktopEntry,
    linuxAutostartPath,
    electronLoginSettings,
    applyLoginItem,
    loginItemIsCurrent,
    startedHidden,
};
