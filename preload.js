// The only bridge between the page and the main process. The page gets these
// nine functions and nothing else: no Node.js, no ipcRenderer, no event objects.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
    /** @returns {Promise<{config: object, view: object, strings: object, locale: string, version: string}>} */
    bootstrap: () => ipcRenderer.invoke('bootstrap'),
    /** @returns {Promise<{ok: boolean, config?: object, strings?: object, locale?: string, warning?: string, errors?: object}>} */
    saveConfig: (config) => ipcRenderer.invoke('save-config', config),
    /** @returns {Promise<{ok: boolean, error?: string}>} */
    startMiner: () => ipcRenderer.invoke('start-miner'),
    /** @returns {Promise<{ok: boolean}>} */
    stopMiner: () => ipcRenderer.invoke('stop-miner'),
    /** @returns {Promise<string>} '' on success, otherwise what went wrong */
    openLogs: () => ipcRenderer.invoke('open-logs'),
    /** Report the height the page content needs, in CSS pixels. */
    resize: (height) => ipcRenderer.send('resize', height),
    hideWindow: () => ipcRenderer.send('hide-window'),
    /** End the app, and mining with it: the way out on a desktop that shows no tray icon. */
    quit: () => ipcRenderer.send('quit'),
    /** Called with a fresh view model whenever the miner state changes. */
    onView: (callback) => {
        ipcRenderer.on('view', (_event, view) => callback(view));
    },
});
