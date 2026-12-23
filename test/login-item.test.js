// "Open at sign-in" per platform: the Windows command line, the Linux
// autostart file and the rule for repairing an entry at startup.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    HIDDEN_FLAG, DESKTOP_FILE_NAME, quoteDesktopExec, linuxDesktopEntry, linuxAutostartPath,
    electronLoginSettings, applyLoginItem, loginItemIsCurrent, startedHidden,
} = require('../lib/login-item');

const WIN_EXE = 'C:\\Program Files\\Moonshot Miner\\Moonshot Miner.exe';
const LINUX_EXE = '/opt/Moonshot Miner/moonshot-miner';
const NAME = 'Moonshot Miner';

// Reads an Exec value back the way the Desktop Entry Specification says a
// launcher does ("The Exec key" and "Value types"). Written from the
// specification, not from the code under test.
function parseExec(value) {
    // 1. Values of type string: \s \n \t \r and \\ are escapes.
    const text = value.replace(/\\([sntr\\])/g, (match, code) => ({ s: ' ', n: '\n', t: '\t', r: '\r', '\\': '\\' }[code]));
    // 2. Arguments are separated by spaces; inside double quotes a backslash
    //    escapes the double quote, the backtick, the dollar sign and itself.
    const args = [];
    let current = null;
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted && char === '\\' && '"`$\\'.includes(text[i + 1])) {
            current += text[++i];
        } else if (char === '"') {
            quoted = !quoted;
            if (current === null) current = '';
        } else if (char === ' ' && !quoted) {
            if (current !== null) args.push(current);
            current = null;
        } else {
            current = (current === null ? '' : current) + char;
        }
    }
    assert.strictEqual(quoted, false, `unbalanced quotes in ${value}`);
    if (current !== null) args.push(current);
    // 3. Field codes: %% is a literal percent sign, anything else is expanded.
    for (const arg of args) assert.ok(!/%(?!%)/.test(arg.replace(/%%/g, '')), `field code left in ${arg}`);
    return args.map((arg) => arg.replace(/%%/g, '%'));
}

function recordingApp({ registered = null, failing = false } = {}) {
    const calls = { set: [], get: [] };
    return {
        calls,
        setLoginItemSettings(settings) {
            if (failing) throw new Error('registry is read-only');
            calls.set.push(settings);
        },
        getLoginItemSettings(options) {
            if (failing) throw new Error('registry cannot be read');
            calls.get.push(options);
            const command = [options.path, ...(options.args || [])].join(' ');
            return { openAtLogin: registered === command };
        },
    };
}

function testExecQuoting() {
    assert.strictEqual(quoteDesktopExec(LINUX_EXE), '"/opt/Moonshot Miner/moonshot-miner"');
    assert.strictEqual(quoteDesktopExec('a"b'), '"a\\\\"b"');
    assert.strictEqual(quoteDesktopExec('a`b'), '"a\\\\`b"');
    assert.strictEqual(quoteDesktopExec('$HOME/app'), '"\\\\$HOME/app"');
    assert.strictEqual(quoteDesktopExec('a\\b'), '"a\\\\\\\\b"');
    assert.strictEqual(quoteDesktopExec('100%'), '"100%%"');
    assert.strictEqual(quoteDesktopExec(42), '"42"');

    const awkward = [
        LINUX_EXE, 'plain', 'two  spaces', 'a"b', 'a`b', '$HOME/bin/$(id)', '100% real', '%f %u %%', 'back\\slash',
        'C:\\spool\\new tab', '\\\\server\\share', 'a\\sb\\nc', 'mix "$` \\ % end', "it's", '/tmp/礦工 app', '"', '\\', '\\"',
    ];
    for (const argument of awkward) {
        assert.deepStrictEqual(parseExec(quoteDesktopExec(argument)), [argument], JSON.stringify(argument));
        assert.deepStrictEqual(parseExec(`${quoteDesktopExec(argument)} ${HIDDEN_FLAG}`), [argument, HIDDEN_FLAG]);
    }
}

function testDesktopEntry() {
    assert.strictEqual(linuxDesktopEntry({ name: NAME, execPath: LINUX_EXE }), [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Moonshot Miner',
        'Exec="/opt/Moonshot Miner/moonshot-miner" --hidden',
        'Terminal=false',
        'X-GNOME-Autostart-enabled=true',
        '',
    ].join('\n'));
    assert.strictEqual(HIDDEN_FLAG, '--hidden');
    // Whatever the name or the path contain, the file keeps one key per line.
    const odd = linuxDesktopEntry({ name: 'Two\r\nLines\n', execPath: '/opt/a"b' });
    assert.strictEqual(odd.split('\n').length, 7);
    assert.ok(odd.includes('\nName=Two Lines \n'));
    for (const execPath of ['/opt/a\nExec=/bin/sh', '/opt/a\rb', '/opt/a\tb', '/opt/a\u0000b', '/opt/a\u007fb']) {
        assert.throws(() => linuxDesktopEntry({ name: NAME, execPath }), /control character/, JSON.stringify(execPath));
    }
}

function testAutostartPath() {
    const home = path.join(os.tmpdir(), 'home-of-nobody');
    const standard = path.join(home, '.config', 'autostart', DESKTOP_FILE_NAME);
    assert.strictEqual(DESKTOP_FILE_NAME, 'moonshot-miner.desktop');
    assert.strictEqual(linuxAutostartPath({ env: {}, homedir: home }), standard);
    assert.strictEqual(linuxAutostartPath({ env: null, homedir: home }), standard);
    assert.strictEqual(linuxAutostartPath({ env: undefined, homedir: home }), standard);
    const custom = path.join(os.tmpdir(), 'xdg');
    assert.strictEqual(linuxAutostartPath({ env: { XDG_CONFIG_HOME: custom }, homedir: home }),
        path.join(custom, 'autostart', DESKTOP_FILE_NAME));
    // The XDG Base Directory Specification: a relative path is invalid and ignored.
    for (const invalid of ['relative/config', '', '.', 42, null]) {
        assert.strictEqual(linuxAutostartPath({ env: { XDG_CONFIG_HOME: invalid }, homedir: home }), standard, String(invalid));
    }
}

function testElectronSettings() {
    // Windows stores a command line: a path with spaces needs its quotes.
    assert.deepStrictEqual(electronLoginSettings(true, 'win32', WIN_EXE),
        { openAtLogin: true, path: `"${WIN_EXE}"`, args: ['--hidden'] });
    assert.deepStrictEqual(electronLoginSettings(false, 'win32', WIN_EXE),
        { openAtLogin: false, path: `"${WIN_EXE}"`, args: ['--hidden'] });
    assert.deepStrictEqual(electronLoginSettings(true, 'darwin', '/Applications/Moonshot Miner.app'), { openAtLogin: true });
    assert.deepStrictEqual(electronLoginSettings(false, 'darwin', '/Applications/Moonshot Miner.app'), { openAtLogin: false });
}

function testApplyOnWindowsAndMac() {
    for (const [platform, expected] of [
        ['win32', { openAtLogin: true, path: `"${WIN_EXE}"`, args: ['--hidden'] }],
        ['darwin', { openAtLogin: true }],
    ]) {
        const app = recordingApp();
        const touched = [];
        const noFs = new Proxy({}, { get: (target, name) => () => { touched.push(name); } });
        const result = applyLoginItem({ enabled: 1, platform, app, fs: noFs, env: {}, homedir: '/', execPath: WIN_EXE, name: NAME });
        assert.deepStrictEqual(result, { ok: true, error: null });
        assert.deepStrictEqual(app.calls.set, [expected], platform);
        assert.deepStrictEqual(touched, [], 'no file is involved');
        applyLoginItem({ enabled: undefined, platform, app, fs: noFs, env: {}, homedir: '/', execPath: WIN_EXE, name: NAME });
        assert.strictEqual(app.calls.set[1].openAtLogin, false, 'anything falsy switches it off');
    }
    const failing = applyLoginItem({
        enabled: true, platform: 'win32', app: recordingApp({ failing: true }), fs, env: {}, homedir: '/', execPath: WIN_EXE, name: NAME,
    });
    assert.strictEqual(failing.ok, false);
    assert.strictEqual(failing.error.message, 'registry is read-only');
}

function testApplyOnLinux() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-login-'));
    try {
        const app = recordingApp();
        const base = { platform: 'linux', app, fs, env: {}, homedir: home, execPath: LINUX_EXE, name: NAME };
        const file = path.join(home, '.config', 'autostart', DESKTOP_FILE_NAME);

        assert.deepStrictEqual(applyLoginItem({ ...base, enabled: false }), { ok: true, error: null }, 'nothing to remove is fine');
        assert.ok(!fs.existsSync(path.dirname(file)), 'switching off creates no folder');

        assert.deepStrictEqual(applyLoginItem({ ...base, enabled: true }), { ok: true, error: null });
        assert.strictEqual(fs.readFileSync(file, 'utf8'), linuxDesktopEntry({ name: NAME, execPath: LINUX_EXE }));
        // Readable by its owner and written by nobody else, whatever the umask
        // of this computer takes away. (Windows has no such bits.)
        if (process.platform !== 'win32') {
            const mode = fs.statSync(file).mode & 0o777;
            assert.strictEqual(mode & 0o400, 0o400, mode.toString(8));
            assert.strictEqual(mode & ~0o644, 0, mode.toString(8));
        }

        // An AppImage runs from a temporary mount: the file to start is $APPIMAGE.
        const appImage = '/home/me/Apps/Moonshot Miner.AppImage';
        applyLoginItem({ ...base, enabled: true, env: { APPIMAGE: appImage } });
        assert.ok(fs.readFileSync(file, 'utf8').includes(`\nExec="${appImage}" --hidden\n`));
        applyLoginItem({ ...base, enabled: true, env: { APPIMAGE: '' } });
        assert.ok(fs.readFileSync(file, 'utf8').includes(`\nExec="${LINUX_EXE}" --hidden\n`), 'an empty variable is not a path');

        assert.deepStrictEqual(applyLoginItem({ ...base, enabled: false }), { ok: true, error: null });
        assert.ok(!fs.existsSync(file));
        assert.deepStrictEqual(app.calls.set, [], 'Electron has no login items on Linux');

        const xdg = path.join(home, 'custom-config');
        applyLoginItem({ ...base, enabled: true, env: { XDG_CONFIG_HOME: xdg } });
        assert.ok(fs.existsSync(path.join(xdg, 'autostart', DESKTOP_FILE_NAME)));

        // A folder that cannot be written, or a path that cannot be quoted, is reported.
        const readOnly = { ...fs, mkdirSync() { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } };
        const refused = applyLoginItem({ ...base, enabled: true, fs: readOnly });
        assert.strictEqual(refused.ok, false);
        assert.strictEqual(refused.error.code, 'EACCES');
        assert.strictEqual(applyLoginItem({ ...base, enabled: true, execPath: '/opt/a\nb' }).ok, false);
        assert.ok(!fs.existsSync(file), 'and nothing half-written is left behind');
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
}

function testIsCurrent() {
    const command = `"${WIN_EXE}" --hidden`;
    const windows = (app) => loginItemIsCurrent({ platform: 'win32', app, fs, env: {}, homedir: '/', execPath: WIN_EXE, name: NAME });
    const current = recordingApp({ registered: command });
    assert.strictEqual(windows(current), true);
    assert.deepStrictEqual(current.calls.get, [{ path: `"${WIN_EXE}"`, args: ['--hidden'] }]);
    assert.strictEqual(windows(recordingApp({ registered: WIN_EXE })), false, 'the unquoted entry of version 1.1');
    assert.strictEqual(windows(recordingApp({ registered: `"${WIN_EXE}"` })), false, 'no --hidden');
    assert.strictEqual(windows(recordingApp({ registered: `"D:\\Old\\Moonshot Miner.exe" --hidden` })), false, 'another folder');
    assert.strictEqual(windows(recordingApp({ registered: null })), false, 'no entry at all');
    assert.strictEqual(windows(recordingApp({ failing: true })), true, 'when it cannot be read it is left alone');
    assert.strictEqual(windows({ getLoginItemSettings: () => ({ openAtLogin: 'yes' }) }), false, 'only a real true counts');

    const mac = recordingApp();
    assert.strictEqual(loginItemIsCurrent({ platform: 'darwin', app: mac, fs, env: {}, homedir: '/', execPath: '/x', name: NAME }), true);
    assert.deepStrictEqual(mac.calls.get, [], 'macOS keeps the item by identity: nothing to compare');

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moonshot-login-'));
    try {
        const base = { platform: 'linux', app: recordingApp(), fs, env: {}, homedir: home, execPath: LINUX_EXE, name: NAME };
        const file = path.join(home, '.config', 'autostart', DESKTOP_FILE_NAME);
        assert.strictEqual(loginItemIsCurrent(base), false, 'no file yet');
        applyLoginItem({ ...base, enabled: true });
        assert.strictEqual(loginItemIsCurrent(base), true);
        // Switched off in the desktop's own settings: still ours, so left alone.
        fs.appendFileSync(file, 'Hidden=true\n');
        assert.strictEqual(loginItemIsCurrent(base), true);
        assert.strictEqual(loginItemIsCurrent({ ...base, execPath: '/opt/moved/moonshot-miner' }), false);
        assert.strictEqual(loginItemIsCurrent({ ...base, env: { APPIMAGE: '/home/me/Moonshot.AppImage' } }), false);
        fs.writeFileSync(file, `[Desktop Entry]\nExec=${LINUX_EXE} --hidden\n`);
        assert.strictEqual(loginItemIsCurrent(base), false, 'an unquoted path with a space starts something else');
        fs.writeFileSync(file, `# Exec="${LINUX_EXE}" --hidden\n`);
        assert.strictEqual(loginItemIsCurrent(base), false, 'a comment is not an entry');
        assert.strictEqual(loginItemIsCurrent({ ...base, execPath: '/opt/a\nb' }), false);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
}

function testStartedHidden() {
    assert.strictEqual(startedHidden(['app.exe', '--hidden']), true);
    assert.strictEqual(startedHidden(['app.exe', '--other', '--hidden', '--more']), true);
    assert.strictEqual(startedHidden(['app.exe']), false);
    assert.strictEqual(startedHidden(['app.exe', '--hidden=1']), false);
    assert.strictEqual(startedHidden(['app.exe', '--Hidden']), false);
    assert.strictEqual(startedHidden(['app.exe', 'hidden']), false);
    for (const argv of [undefined, null, '--hidden', { 0: '--hidden' }]) assert.strictEqual(startedHidden(argv), false, String(argv));
    // macOS has no argument for login launches; Electron reports it instead.
    assert.strictEqual(startedHidden(['app'], { wasOpenedAtLogin: true }), true);
    assert.strictEqual(startedHidden(['app'], { wasOpenedAtLogin: false }), false);
    assert.strictEqual(startedHidden(['app'], { wasOpenedAtLogin: 'true' }), false);
    assert.strictEqual(startedHidden(['app'], {}), false);
    assert.strictEqual(startedHidden(['app'], null), false);
}

module.exports = function run() {
    testExecQuoting();
    testDesktopEntry();
    testAutostartPath();
    testElectronSettings();
    testApplyOnWindowsAndMac();
    testApplyOnLinux();
    testIsCurrent();
    testStartedHidden();
    process.stdout.write('  login-item: Exec quoting read back per the specification, the autostart file, and the repair rule\n');
};
