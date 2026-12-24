// Electron entry point. Everything the app does is wired in lib/app.js, which
// takes Electron as an argument so the same code runs under test.
const electron = require('electron');
const { Worker } = require('worker_threads');
const { startApp } = require('./lib/app');

startApp({ electron, process, rootDir: __dirname, Worker });
