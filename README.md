# Moonshot Miner 🚀

Read in [English](README.md) | [中文](README.zh-TW.md)

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Version](https://img.shields.io/github/v/release/harry18456/moonshot-miner)
![CI](https://github.com/harry18456/moonshot-miner/actions/workflows/ci.yml/badge.svg)
![Platform](https://img.shields.io/badge/platform-win%20%7C%20mac%20%7C%20linux-lightgrey.svg)

> **Note**: This project was built through **Vibe Coding** with [Google DeepMind's Antigravity](https://deepmind.google/).  
> This project was born from human-AI collaboration (Vibe Coding), showcasing the joy and possibilities of co-development.

Moonshot Miner is a small Bitcoin **solo** miner that lives in your system tray. It mines with your CPU, directly against `stratum.ckpool.org`, and if it ever finds a block, the reward is paid to your own address.

It is a lottery ticket, not an income: read [What to expect](#-what-to-expect) before you start.

<p align="center">
  <img src="docs/screenshots/en-main.png" width="350" align="top" alt="The status window while mining">
  <img src="docs/screenshots/en-settings.png" width="350" align="top" alt="The status window with the settings open">
</p>

## ✨ Features

*   **Real solo mining**: Stratum V1 to `stratum.ckpool.org:3333`. The pool keeps a 2% fee; the rest of a block goes to your address.
*   **Tray app**: a small always-on-top status window. Click the tray icon to show or hide it. On macOS, and on a Linux desktop where a click opens the icon's menu, use **Show window** in that menu. Closing the window keeps the miner running.
*   **Says what it is doing**: one line of plain text tells you the state, the reason for a problem, and when the next retry comes.
*   **Share history**: accepted and rejected totals and the last answer from the pool. The totals survive a restart.
*   **Checks every job**: work that does not pay (almost all of) the block to your address is refused before a single hash is spent on it.
*   **Recovers by itself**: reconnects with a growing delay, notices a silent connection after 90 seconds, restarts a mining thread that crashed, and tries again when the pool refuses the sign-in.
*   **Does not trust the pool**: Stratum is plain text, so anybody on the network path can write what "the pool" says. Its words are shown in one place only, labelled *Pool message*. A pool that sends far too much is dropped for a minute, and work for a block far easier than Bitcoin's is refused.
*   **CPU limit**: 1% to 100% of one core.
*   **Log files**: every start, stop, connection change, share and error, with rotation. The shares are kept in a second file of their own.
*   **English and 繁體中文**, following the system language or your own choice.
*   **Minimal mode**, **start mining when the app opens**, **open the app when I sign in**, and optional **desktop notifications**.
*   **Locked down**: sandboxed page, strict content security policy, no runtime dependencies.

## 📥 Download

Get the file for your system from the [latest release](https://github.com/harry18456/moonshot-miner/releases/latest):

| System | File |
| :--- | :--- |
| Windows 10 / 11 | `.exe` installer |
| macOS | `.dmg` (`arm64` for Apple silicon, `x64` for Intel) |
| Linux | `.AppImage` |

From version 1.2.0 on, each release also has a `SHA256SUMS.txt` to check your download against.

The builds are **not code-signed**: this is a hobby project without a certificate.

*   **Windows**: SmartScreen warns about an unknown publisher. Choose **More info**, then **Run anyway**.
*   **macOS**: open **System Settings → Privacy & Security** and choose **Open Anyway**, or remove the quarantine flag:
    `xattr -dr com.apple.quarantine "/Applications/Moonshot Miner.app"`
*   **Linux**: make the file executable (`chmod +x Moonshot-Miner-*.AppImage`) and run it. If it does not start, see the [AppImage FUSE note](https://github.com/AppImage/AppImageKit/wiki/FUSE). On GNOME the tray icon needs the *AppIndicator* extension.

Windows is the system this app is developed and used on. The macOS and Linux builds are built and started by the automated checks only, so reports about them are very welcome.

## 🚀 Quick start

1.  Start the app. The status window appears in the corner of the screen.
2.  Click the gear ⚙️ to open the settings.
3.  Enter your Bitcoin address (for example `162e2cFD2RRYHhvsb3bGthPzYefnXT83s9`). Addresses that start with `1`, `3`, `bc1q` or `bc1p` work.
4.  Click **Save and apply**. A typing mistake in the address is caught here.
5.  Click **Start mining**.

The status goes from *Connecting* to *Mining*, and the line below it tells you how long one share takes on average at your speed.

Good to know:

*   Drag the window by its title. It remembers where you put it.
*   The ✕ button hides the window to the tray. **Quit Moonshot Miner** is in the tray menu and at the bottom of the settings panel.
*   Starting the app a second time brings the window of the running copy back.

## ⚙️ Settings

| Setting | What it does | Default |
| :--- | :--- | :--- |
| **Your Bitcoin address** | Where a block reward would be paid. Checked for typing mistakes when you save. | (empty) |
| **CPU usage** | How much of one CPU core the miner may use, 1–100%. Higher is faster, uses more power and makes more heat. | 50% |
| **Minimal mode** | Shows only the status, a problem if there is one, and the buttons. | Off |
| **Start mining when the app opens** | Starts the miner without a click. | Off |
| **Open the app when I sign in** | Starts the app with the computer, hidden in the tray. Works with the installed app. | Off |
| **Notify me when the pool answers a share** | A desktop notification for an accepted or a rejected share, at most one of each kind per 30 seconds. A possible **block** is always announced. | On |
| **Language** | Same as system, English, or 繁體中文. | Same as system |

Settings from older versions are converted automatically (the old *Intensity* becomes *CPU usage*).

### Where things are stored

| | Windows | macOS | Linux |
| :--- | :--- | :--- | :--- |
| Settings (`config.json`), share totals and window position (`state.json`) | `%APPDATA%\MoonshotMiner\` | `~/Library/Application Support/MoonshotMiner/` | `~/.config/MoonshotMiner/` |
| Logs (`moonshot.log`, `shares.log`) | `%APPDATA%\MoonshotMiner\logs\` | `~/Library/Logs/MoonshotMiner/` | `~/.config/MoonshotMiner/logs/` |

**Open log folder** in the settings panel and in the tray menu takes you to the logs. `moonshot.log` has everything: one JSON object per line, at most three files of 1 MB each. `shares.log` has the lines about shares a second time, so that a long run of connection problems cannot push them out. The app writes your address into both only as its first and last characters, and shortens it in the same way where the pool repeats it.

## 🎲 What to expect

This is **CPU mining**. The numbers are honest and not encouraging:

*   A **share** is a hash good enough to prove to the pool that your computer is working. It is not a block and pays nothing. The miner asks the pool for share difficulty 1; at 250 kH/s one share takes about **4.8 hours** on average (2³² hashes ÷ your speed).
*   A **block** needs a hash that meets the network difficulty, which is above 10¹⁴ in 2026. At the same 250 kH/s that is, on average, **tens of billions of years**.

These are averages of a random process, not deadlines: the next hash is as likely to win as any other. Think of it as "winning the lottery jackpot twice in a row", and run it for the fun of holding the ticket.

An **accepted share** only means that mining works. If the app ever shows **Possible block found**, look up your address in a block explorer.

## 🐛 Troubleshooting

*   **It stays on *Connecting***: the line under the status says why and when the next try comes. Check your network; a firewall must allow outgoing TCP to port 3333.
*   **"The pool did not accept your address"**: the app tries again by itself, after 1, 5 and 15 minutes and then every 30 minutes. A pool can refuse a good address for a while; ckpool does when its own Bitcoin node gives no answer. If it goes on, check the address in the settings: the pool accepts Bitcoin mainnet addresses only.
*   **A "Refused … work" line, then "Waiting for work that can be mined."**: the pool, or somebody on the network path who writes in its name, keeps sending work that the miner does not hash (for example work that would pay another address). Nothing is mined meanwhile, and mining goes on by itself as soon as good work arrives. If it stays like this, try another network: a proxy or a public Wi-Fi can be the cause. The log has the details.
*   **"The miner stopped unexpectedly several times"**: the app waits 30 minutes and tries again. The log has the reason.
*   **No share yet**: see [What to expect](#-what-to-expect). Hours without a share are normal. The pool starts every connection at difficulty 10000 and lowers it to 1 a moment after sign-in.
*   **A share was rejected**: a rejection now and then is normal, for example when new work arrived while the share was on its way. The window gives the reason in the app's own words; the pool's exact words are in the log.
*   **No tray icon (Linux)**: start the app again to bring the window back. **Quit Moonshot Miner** is at the bottom of the settings panel. See the GNOME note under [Download](#-download).
*   **The window is not in the corner, or not on top (Linux with Wayland)**: under Wayland an app cannot place its own window or keep it on top. Start the app with `--ozone-platform=x11` to get both.
*   **No notifications (macOS)**: macOS may show none for this build, because it is not signed with a developer certificate.
*   **Anything else**: open the log folder and look at the last lines of `moonshot.log`. Please attach them when you [report a bug](https://github.com/harry18456/moonshot-miner/issues).

## 🛠 Build from source

You need [Node.js](https://nodejs.org/) 22.12 or newer.

```bash
git clone https://github.com/harry18456/moonshot-miner.git
cd moonshot-miner
npm ci

npm start              # run the app (it keeps its own data folder, MoonshotMiner-dev)
npm test               # unit and integration tests
npm run test:e2e       # the real app against a stand-in pool (opens a window)
npm run dist           # build the installer for the system you are on, into dist/
```

On Windows, `npm run dist` unpacks build tools that contain symbolic links. If it stops with `Cannot create symbolic link`, switch on *Developer Mode* in the Windows settings. The other way is `build_helper.bat`: it runs the whole build with administrator rights, and is usually needed only once, because the unpacked tools stay in a cache.

Build each system's installer on that system. Releases are built by GitHub Actions on Windows, macOS and Linux when a version tag is pushed.

More for contributors: [CONTRIBUTING.md](CONTRIBUTING.md). How the code is organised: [CLAUDE.md](CLAUDE.md). What changed: [CHANGELOG.md](CHANGELOG.md). Reporting a vulnerability: [SECURITY.md](SECURITY.md).

## 📄 License

[MIT](LICENSE)

---
*Built with ❤️ by Antigravity & User (Vibe Coding)*
