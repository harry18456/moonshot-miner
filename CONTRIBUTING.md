# Contributing to Moonshot Miner

First off, thanks for taking the time to contribute! ❤️

All types of contributions are encouraged and valued. See the [Table of Contents](#table-of-contents) for different ways to help and details about how this project handles them. Please make sure to read the relevant section before making your contribution. It will make it a lot easier for us maintainers and smooth out the experience for all involved.

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [I Have a Question](#i-have-a-question)
- [I Want To Contribute](#i-want-to-contribute)
  - [Reporting Bugs](#reporting-bugs)
  - [Suggesting Enhancements](#suggesting-enhancements)
  - [Your First Code Contribution](#your-first-code-contribution)
- [Development](#development)

## Code of Conduct

This project and everyone participating in it is governed by the [Moonshot Miner Code of Conduct](CODE_OF_CONDUCT.md). By participating, you are expected to uphold this code. Please report unacceptable behavior to the project maintainers.

## I Have a Question

> If you want to ask a question, we assume that you have read the available [Documentation](README.md).

Before you ask a question, it is best to search for existing [Issues](https://github.com/harry18456/moonshot-miner/issues) that might help you. In case you've found a suitable issue and still need clarification, you can write your question in this issue. It is also advisable to search the internet for answers first.

## I Want To Contribute

### Reporting Bugs

Before creating bug reports, please check the following list as you might find out that you don't need to create one.

- **Check the debugging guide.** usage instructions in the `README.md`.
- **Search existing issues.**
- **Create a new issue:** Provide a clear and descriptive title, describe the exact steps to reproduce the problem, and describe the behavior you observed after following the steps.

### Suggesting Enhancements

This section guides you through submitting an enhancement suggestion for Moonshot Miner, **including completely new features and minor improvements to existing functionality**. The following guidelines will help maintainers and the community to understand your suggestion and find related suggestions.

- **Use a clear and descriptive title** for the issue to identify the suggestion.
- **Provide a step-by-step description of the suggested enhancement** in as many details as possible.
- **Explain why this enhancement would be useful** to most Moonshot Miner users.

### Your First Code Contribution

1. Fork the project and create a branch (`git checkout -b feature/AmazingFeature`).
2. Set up and check your change as described in [Development](#development).
3. Commit with a [Conventional Commits](https://www.conventionalcommits.org/) message, for example `fix: keep the window on screen`.
4. Push the branch and open a Pull Request. CI runs the same checks on Windows, macOS and Linux.

## Development

You need [Node.js](https://nodejs.org/) 22.12 or newer.

```bash
npm ci                 # install exactly what package-lock.json names
npm start              # run the app from source
npm test               # unit and integration tests (about ten seconds)
npm run coverage       # the same tests, and fails below the coverage thresholds
npm run test:e2e       # the real app against a stand-in pool; opens a window
npm run pack           # build the unpacked app into dist/
npm run test:packaged  # check what was packed and start it once
```

- A run from source is a separate app named `MoonshotMiner-dev`. It has its own settings and log, so it does not disturb an installed copy.
- `node test/run.js stratum` runs only the test groups whose name contains `stratum`.
- `MOONSHOT_E2E_SHOTS=<folder> npm run test:e2e` saves a picture of the window at every stage. Look at them after a change to the page.
- On Linux without a display, run the end-to-end test under `xvfb-run`.
- After a change to `devDependencies`, run `npx npm@11.21.3 install --package-lock-only`. An older npm leaves packages out of `package-lock.json`, and CI then refuses it.

What a change is expected to keep:

- **Tests first.** A fix starts with a test that fails without it.
- **No runtime dependencies.** `dependencies` in `package.json` stays empty.
- **Both languages.** Every text a person reads is in `lib/i18n.js`, in English and in Traditional Chinese.
- **No wallet address in the log.** Use `maskAddress`, and `maskAddressIn` for anything a pool said.
- **The pool is not trusted.** Whatever it sends is checked for type and size before it is used. Its words are shown in one line only, labelled "Pool message"; every other text is the app's own.
- **A test names its platform.** CI runs on Windows, macOS and Linux, so a test that is about one of them asks for it: `launch({ electron: { platform: 'win32' } })`.

[CLAUDE.md](CLAUDE.md) describes how the code is organised.

## Attribution
This guide is based on the **contributing-gen**. [Make your own](https://github.com/bttger/contributing-gen)!
