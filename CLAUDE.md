# CLAUDE.md

Moonshot Miner is an Electron tray app that solo-mines Bitcoin with the CPU over Stratum V1 (`stratum.ckpool.org:3333`). It is a lottery ticket and a teaching project: what the window says must be true, and a block reward must reach the user's address. Speed comes after both.

## Commands

`package.json` lists the scripts. What to run when:

- After any change: `npm run coverage` (the unit suite with its thresholds) and `npm run test:e2e` (the real app against a stand-in pool; it opens a window).
- After a change to packaging, to `build` in `package.json`, or a new file the app loads at run time: `npm run pack`, then `npm run test:packaged`.
- One test group: `node test/run.js <part of the group name>`, for example `node test/run.js stratum`.
- To look at the UI: `MOONSHOT_E2E_SHOTS=<dir> npm run test:e2e` saves a picture of every stage.

## Shape

```
renderer.js  ──IPC through preload.js──▶  lib/app.js  ──worker_threads──▶  miner.worker.js
  (page)                                   (main)                           (socket + nonce loop)
```

- **Main is the single source of truth.** `lib/miner-controller.js` owns the worker thread and the miner state. `lib/view-model.js` turns that state into the exact text and colours. `renderer.js` copies a view into the page and sends clicks back; it keeps no mining state.
- `lib/app.js` is the composition root: the one module that wires Electron, files, timers and the Worker together. Every other module in `lib/` takes what it needs as arguments, so it runs in plain Node under test.
- `miner.worker.js` reports to main through structured messages. `applyWorkerMessage` in `lib/miner-controller.js` is the list of them; the one message it leaves out is `stopped`, the answer to a stop request.
- Mining ends by itself for one reason only: `fatal` from the worker, which means there is no address that can be paid. Everything else is retried. Trouble that lasts (the pool refuses the sign-in twice in a row, its work is refused twice in a row and the worker says `lasting`, the worker keeps crashing) is phase `ERROR` with `running: true`; `onMinerChange` in `lib/app.js` then brings the window up once, without focus.
- The page can call the functions in `preload.js` and nothing else. `lib/ipc.js` checks the sender of every call.
- Settings: schema, defaults and the conversion of old settings are in `lib/config-validation.js`.

## Conventions

- Zero runtime dependencies: `dependencies` in `package.json` stays empty.
- Text a person reads goes through `lib/i18n.js`, in English and zh-TW. `test/i18n.test.js` keeps the two in step.
- The log (`lib/logger.js`) is JSON lines with snake_case event names. A wallet address goes into it through `maskAddress` only; what a pool said goes through `maskAddressIn`. The events in `SHARE_LOG` (`lib/app.js`) are written to `shares.log` as well.
- State is frozen at every depth. A change builds a new object.
- A pool is untrusted input, and Stratum is plain text: anybody on the network path can speak for the pool. Parse and bound it in `lib/stratum-protocol.js`. Its words go to the log and to the one line labelled "Pool message" (`detail.notice`). Every other text a person reads is the app's own, chosen by a code: `error.<CODE>` and `formatRejection` in `lib/i18n.js`.
- A test names the platform it is about. `launch()` in `test/app-harness.js` takes the platform of the computer it runs on, and CI runs on three.
- Behaviour starts with a failing test. The fakes: `test/fake-electron.js` with `test/app-harness.js` (main process), `test/worker-harness.js` (the worker on an in-memory socket), `test/controller-harness.js`, `test/logger-harness.js` (real files; a disk that is busy for a moment is asked again, so a case that fails has failed), `test/dom-stub.js` (built from the real `index.html`), `test/fake-pool.js` (a TCP pool that verifies every share).

## Things that bite

- **Byte order.** Stratum sends the header fields in three different byte orders. `buildBlockHeader` and `computeMerkleRoot` in `lib/hash-utils.js` are pinned by mainnet known answers in `test/hash-utils.test.js`. Change them together with a known-answer test.
- **Payout check.** Stratum is plaintext, so every coinbase must pay at least 90% to the user's address before it is hashed (`payoutProblem` in the worker, `lib/coinbase.js`). The check runs on the exact bytes that are hashed.
- **Two apps on one machine.** A development run (`electron <folder>`, told by `process.defaultApp`) is named `MoonshotMiner-dev`, with its own data folder and its own single-instance lock. Only a development run reads `.env` (`WALLET_ADDRESS`), `MOONSHOT_POOL_HOST`, `MOONSHOT_POOL_PORT` and `MOONSHOT_E2E`.
- **Stand-in pool.** A pool named by `MOONSHOT_POOL_HOST` gets `easyWork`: no minimum difficulty, no limit on lines, no floor for the block difficulty (`EASY_WORK` in `miner.worker.js`). `test/worker-harness.js` switches it on by default; `test/hostile-pool.test.js` runs with the limits of a real pool.
- **Installers.** Running the NSIS installer replaces the installed copy and stops its miner. Check a build with `npm run test:packaged`: it starts the unpacked app on a temporary data folder. For a build outside `dist/`: `npx electron-builder --dir --publish never -c.directories.output=<dir>`, then `node test/e2e/packaged.js <dir>`.
- **Lock file.** CI runs `npm ci` with the npm that comes with Node 24. An older npm (11.6 for one) drops optional packages from `package-lock.json` on every `npm install`, and CI then stops with `Missing: ... from lock file`. After a change to `devDependencies`, write the file with the npm version that CI prints in its "Set up Node.js" step: `npx npm@11.21.3 install --package-lock-only`. (`npx npm@11` is not enough: it takes an installed 11.x, however old.)
- **Fuses.** `grantFileProtocolExtraPrivileges` stays on. The page is loaded from `file://` inside the asar; with the fuse off it does not load (`window_load_failed` in the log).
- **Window.** The window is as tall as its content and hangs on a spot that only a drag moves (`lib/window-geometry.js`). Content taller than the screen scrolls inside the window; `test/e2e/driver.js` checks both.
- **ckpool, as seen live in 2026-12.** A connection starts at difficulty 10000 and gets 1 right after `mining.suggest_difficulty`. The coinbase pays 98% to the signed-in address. A refused address comes back as a plain string, a refused share as `[code, text, null]`. ckpool asks its own bitcoind whether an address is valid, once; no answer counts as "invalid". So a good address can be refused for a while, and a refused sign-in is retried.
- **Sleep.** A wait is counted down by the wall clock (`retryAt`) and ended by a timer. Where timers do not count the time a computer sleeps (Linux at least), a wait that was running when it fell asleep ends later than the countdown says, by the length of that wait at most. Nothing corrects this yet.
- **macOS in CI.** On a pull request electron-builder skips the signature unless `CSC_FOR_PULL_REQUEST` is set (`ci.yml`). Without the ad hoc signature an Apple Silicon app with changed fuses does not start.

## Releases

Add the version to `CHANGELOG.md`, merge to `main`, then push the tag `vX.Y.Z` that equals `version` in `package.json`. `.github/workflows/release.yml` refuses a tag that is not on `main` (a guard against a slip: the workflow is read from the tagged commit), builds on Windows, macOS and Linux, and one job publishes. `ci.yml` runs the same checks on every push to `main` and on every pull request.
