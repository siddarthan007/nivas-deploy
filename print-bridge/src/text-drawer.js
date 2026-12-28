'use strict';

// The hidden window that draws Nepali text (text-drawer-page.js). It opens with
// the first line that needs it and closes after a quiet spell, so a hotel that
// prints only English never pays for it.

const path = require('path');
const { BrowserWindow } = require('electron');

const DRAW_LIMIT_MS = 4000;
const START_LIMIT_MS = 30_000;
const QUIET_MS = 10 * 60 * 1000;

let win = null;
let opening = null;
let openedAt = 0;
let quietTimer = null;

function close() {
    clearTimeout(quietTimer);
    const old = win;
    win = null;
    opening = null;
    if (old && !old.isDestroyed()) old.destroy();
}

function open() {
    if (opening) return opening;
    const opened = new BrowserWindow({
        show: false, skipTaskbar: true, width: 600, height: 200,
        webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true },
    });
    // Only this window: a newer one may have taken its place by then.
    const drop = () => { if (win === opened) close(); };
    opened.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    opened.webContents.on('will-navigate', (event) => event.preventDefault());
    opened.webContents.on('render-process-gone', drop);
    win = opened;
    openedAt = Date.now();
    opening = opened.loadFile(path.join(__dirname, 'text-drawer.html'));
    opening.catch(drop);
    return opening;
}

/** Resolves to { width, height, bits, src }; rejects when nothing comes back in time. */
async function drawText(spec) {
    clearTimeout(quietTimer);
    let limit;
    const late = new Promise((_, reject) => {
        limit = setTimeout(() => {
            // A slow PC may still be starting the window: leave it for the next
            // ticket. One that is stuck must not hold up that ticket as well.
            const starting = win && win.webContents.isLoading() && Date.now() - openedAt < START_LIMIT_MS;
            if (!starting) close();
            reject(new Error(`no picture within ${DRAW_LIMIT_MS / 1000} seconds`));
        }, DRAW_LIMIT_MS);
    });
    try {
        await Promise.race([open(), late]);
        return await Promise.race([win.webContents.executeJavaScript(`drawText(${JSON.stringify(spec)})`), late]);
    } finally {
        clearTimeout(limit);
        clearTimeout(quietTimer);
        quietTimer = setTimeout(close, QUIET_MS);
    }
}

module.exports = { drawText };
