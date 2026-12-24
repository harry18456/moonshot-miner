# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-24

### Added
- **Log files**: `logs/moonshot.log` records every start, stop, connection change, share and error as one JSON object per line (three files of 1 MB at most). `logs/shares.log` keeps the lines about shares a second time, so that connection trouble cannot push them out. "Open log folder" is in the settings panel and in the tray menu.
- **Status line**: plain text under the speed says what the miner is doing, why something went wrong and when the next retry comes.
- **Share history**: accepted and rejected totals, kept across restarts, and the last answer from the pool.
- **Payout check**: work that does not pay at least 90% of the block to the configured address is refused before it is hashed.
- **Self-recovery**: a connection that is silent for 90 seconds is replaced, sign-in has a timeout, reconnect waits double from 5 seconds up to a minute, and a mining thread that crashed, or could not be created again, is restarted. After more than five crashes in ten minutes the app waits 30 minutes before the next try. A sign-in that the pool refuses is tried again after 1, 5 and 15 minutes and then every 30 minutes: ckpool refuses a good address while its own Bitcoin node gives no answer.
- **Trouble that lasts is shown once**: when the pool refuses the sign-in twice in a row, when it sends work that the miner refuses twice in a row, when the mining thread keeps crashing or when mining cannot start, the window comes up by itself, without taking the keyboard.
- **Possible block**: a hash that meets the network target gets its own notification and log line.
- **CPU usage** setting (1-100% of one core). It replaces Intensity; old settings are converted.
- **Traditional Chinese** interface and a language setting.
- A hide button, a window that remembers its position, and a second start that shows the running window.
- **Quit Moonshot Miner** at the bottom of the settings panel, for desktops that show no tray icon.
- Bitcoin addresses are checked locally (Base58Check, Bech32, Bech32m), with a message that says what is wrong.
- A setting to switch share notifications off. Notifications are limited to one per kind per 30 seconds, and a click on one opens the window.
- CI on every pull request and every push to `main` (Windows, macOS, Linux): unit tests with coverage thresholds, an end-to-end test of the real app against a stand-in pool, and a smoke test of the packaged app.

### Changed
- The main process is the single source of truth for the miner state; the page only shows it. The code moved into small modules in `lib/`.
- The settings panel grows upwards and stays on screen. Content taller than the screen scrolls inside the window.
- Start always uses the saved settings, and Save reports success or the problem in the panel (no more alert boxes).
- The hashing loop is about twice as fast.
- Electron 39 to 45 and electron-builder 26.18. `electron-store` and `dotenv` are gone: the app has no runtime dependencies.
- A development run (`npm start`) has its own data folder and no longer touches the installed app's settings or its sign-in entry.
- Releases: three build jobs and one publish job, checksums in `SHA256SUMS.txt`, actions pinned to commit SHAs, installers named `Moonshot-Miner-<version>-<os>-<arch>`. The release workflow refuses a tag that is not on the default branch (a guard against a slip: the workflow is read from the tagged commit), and it builds without a package cache.
- Linux: the menu entry inside the AppImage no longer switches the browser sandbox off. The start script does that only where the system has no user namespaces.
- Packaged builds switch on Electron fuses and ASAR integrity checking. The default menu and its shortcuts are removed.
- New app and tray icons with real transparency.

### Fixed
- A refused wallet address showed `Authorization failed (n)` and ended mining. The window now says that the pool did not accept the address, and mining tries again.
- macOS: a click on the menu bar icon showed or hid the window while it opened the menu.
- The speed stayed on screen after Stop, and the tray tooltip could say "mining" when nothing was mined.
- A crash of the mining thread went back to idle without a word; it is now shown, logged and recovered.
- A hostile or broken pool message could make the miner allocate large amounts of memory or stop it.
- `icon.png` was a JPEG file with a painted checkerboard instead of transparency.

### Security
- The page is checked as the sender of every IPC call, permission requests are refused, and navigation and new windows are blocked.
- The content security policy is set on the response headers as well as in the page.
- Stratum is plain text, so anybody on the network path can speak for the pool. What a pool says is now shown in one place only, labelled "Pool message", without characters that are not seen, and only until the next connection starts. Errors, the share line and notifications use the app's own fixed texts, and the pool's words go to the log.
- A pool that sends more than a pool has reason to (a burst of 30 lines, then one line a second) is dropped for a minute.
- Work for a block with a difficulty below 10¹² is refused (Bitcoin's is above 10¹⁴), so forged work cannot produce "Possible block found".
- A share difficulty above 10²⁰ is taken as 10²⁰, and a hash that makes the block is sent whatever share difficulty was asked for: a forged difficulty cannot keep a winning hash on this computer.
- In the log, the wallet address is shortened inside a pool's words as well, also where the text was cut off inside the address, and characters that a text viewer acts on (line separators, direction overrides) are written as escapes.
- The development switches (`.env`, `MOONSHOT_POOL_HOST`, `MOONSHOT_POOL_PORT`, `MOONSHOT_E2E`) are read by an `electron <folder>` run only, and not by an installed app whose program file was renamed.
- Dependabot proposes a new version a week after it came out.

## [1.1.2] - 2026-10-17

_Version 1.1.2 was not published as a release. Its changes are part of 1.2.0._

### Fixed
- Preserve zero-millisecond mining intensity in the worker and settings UI.
- Apply pool difficulty changes to the next job and preserve fractional target precision.
- Cancel stale mining callbacks after reconnects and replace work even when job IDs are reused.
- Continue nonce searches without random restarts and support full-width extraNonce2 rollover.
- Distinguish submitted, accepted, and rejected shares while keeping worker controls available.

### Changed
- Use the current CKPool Stratum endpoint and request share difficulty 1 after authorization.
- Add protocol, share reconstruction, reconnect, nonce rollover, and renderer regression tests.
- Exclude local agent settings from application installers.

## [1.1.1] - 2026-06-16

### Fixed
- Mining starts only after the pool has authorized the miner.
- The hashrate is measured over the whole mining cycle, and extraNonce2 is encoded the same way for hashing and for submitting.

### Security
- The page runs sandboxed with a content security policy, and only one copy of the app can run.
- Settings and the wallet address are validated before they are used.

### Added
- The first unit and integration tests. The release workflow runs them before building.

## [1.1.0] - 2026-02-15

### Fixed
- A race between reconnect attempts, mining on a connection that was already closed, and shares that waited for an answer forever.
- Fractional pool difficulty and the upper limit of the share target.

### Added
- A notification when the pool rejects a share.

## [1.0.9] - 2026-02-06

### Fixed
- Share submission followed the Stratum protocol incorrectly: the nonce is now sent as big-endian hex, the previous block hash is word-swapped, and the merkle root is built from the coinbase.
- Difficulty below 1, the handling of share answers, and the roll-over of extraNonce2.

### Changed
- A more accurate hashrate figure.

## [1.0.7] - 2026-01-09

### Changed
- **Optimized Build Size**: Reduced installer size by ~77% (from >400MB to ~96MB) by excluding development files.
- **UI Fix**: Adjusted intensity slider to allow setting full range (0-1000ms), fixing the off-by-one error.
- **Repository Name**: Updated project metadata to `moonshot-miner`.

## [1.0.6] - 2026-01-09

### Added
- **Cross-Platform Support**: Detailed build instructions for macOS and Linux.
- **MIT License**: Open-sourced the project under the MIT License.
- **English README**: Added full English documentation and language toggle.
- **Community Standards**: Added CONTRIBUTING.md, CODE_OF_CONDUCT.md, and SECURITY.md.
- **Vibe Coding Attribution**: Acknowledged the AI-assisted development process.

### Changed
- Refined `README.md` with detailed settings documentation and a more colloquial probability disclaimer.
- Improved `.gitignore` patterns for better development hygiene.

## [1.0.0] - 2026-01-09

### Added
- **Solo Mining**: Real Stratum protocol implementation for solo.ckpool.org.
- **UI**: Frameless, always-on-top floating window with minimal mode.
- **System Tray**: Background operation with tray icon control.
- **Notifications**: Native system notifications for found shares/blocks.
- **Auto-Start**: Options for mining on startup and auto-launching at login.
