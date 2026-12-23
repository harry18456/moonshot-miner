// Registers the main-process side of the IPC channels listed in preload.js.
// Every message is checked to come from the app's own window before anything
// is done with it (Electron security checklist: validate the sender of all IPC).

/**
 * @param {object} deps
 * @param {{ handle: Function, on: Function }} deps.ipcMain
 * @param {(event: object) => boolean} deps.isTrustedSender
 * @param {{ warn: Function, error: Function }} deps.logger
 * @param {Record<string, Function>} deps.handlers    request/response channels (ipcRenderer.invoke)
 * @param {Record<string, Function>} deps.listeners   one-way channels (ipcRenderer.send)
 */
function registerIpc({ ipcMain, isTrustedSender, logger, handlers, listeners }) {
    // Anything but a clear yes is a no, also when the check itself fails.
    function accepts(event, channel) {
        let trusted = false;
        try {
            trusted = isTrustedSender(event) === true;
        } catch (error) {
            logger.error('ipc_check_failed', { channel, error });
        }
        if (!trusted) logger.warn('ipc_rejected', { channel });
        return trusted;
    }

    for (const [channel, handler] of Object.entries(handlers)) {
        ipcMain.handle(channel, async (event, ...args) => {
            if (!accepts(event, channel)) throw new Error('Untrusted sender');
            try {
                return await handler(...args);
            } catch (error) {
                // The page only sees a short message; the log gets the stack.
                logger.error('ipc_failed', { channel, error });
                throw error;
            }
        });
    }
    for (const [channel, listener] of Object.entries(listeners)) {
        ipcMain.on(channel, (event, ...args) => {
            if (!accepts(event, channel)) return;
            try {
                listener(...args);
            } catch (error) {
                logger.error('ipc_failed', { channel, error });
            }
        });
    }
}

module.exports = { registerIpc };
