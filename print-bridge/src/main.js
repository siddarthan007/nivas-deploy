'use strict';

// Nivas Print Bridge - Electron tray app.
// Runs in the background on the hotel PC: a tray icon that shows when printing
// stopped, a local server for its own pages, and start-at-login so it is always
// there. Its window opens when a person starts the program, not at login.

const { app, Tray, Menu, nativeImage, shell, dialog, ipcMain, BrowserWindow, nativeTheme, Notification, screen, session } = require('electron');
const { autoUpdater } = require('electron-updater');
const { createUpdates } = require('./updates');
const { releasePage } = require('./release-trust');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { startServer } = require('./server');
const { startPoller } = require('./poller');
const { connection, stateOf, summarise } = require('./status-page');
const { openComputer } = require('./this-computer');
const { createNotice } = require('./trouble-notice');
const { findTicketPrinters } = require('./discovery');
const { DebugStore } = require('./debug-store');
const printQueue = require('./queue');
const { bridgeRequest } = require('./bridge-request');
const { setDrawer } = require('./native-text');
const { drawText } = require('./text-drawer');
const { normalizeConfig, checkPing, readForm } = require('./config');
const { writePrivateFileAtomic, encryptSecret, decryptSecret } = require('./secure-store');

const BRIDGE_PORT = 9250;
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const VERSION = require('../package.json').version || '0.0.0';
const LOG_FILE = path.join(app.getPath('userData'), 'bridge.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024; // 5MB - rotate with timestamp
const LOG_MAX_ARCHIVES = 5; // keep last 5 archived logs
const CONFIG_FILE = path.join(app.getPath('userData'), 'config.json');
const TOKEN_FILE = path.join(app.getPath('userData'), 'bridge-token');
const COMPUTER_FILE = path.join(app.getPath('userData'), 'computer.json');
// The login item starts it with this, so that no window opens every morning.
const AT_LOGIN = '--at-login';

let tray = null;
let serverHandle = null;
let pollerHandle = null;
let lastStatuses = [];
let queueStatus = { configured: false, connected: false };
let configWindow = null;
let debugWindow = null;
let computer = null;
let mdnsService = null;
let debugAccessToken = null;

// ---- Print-queue config (Nivas account address + printer pairing key) -----------------------
function loadConfig() {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        // New installs persist the pairing key encrypted with the OS keychain
        // (safeStorage); legacy plaintext printKey stays supported.
        const decryptedKey = decryptSecret(raw.printKeyEnc) || '';
        return normalizeConfig(raw, {
            apiUrl: process.env.NIVAS_API_URL || '',
            printKey: process.env.NIVAS_PRINT_KEY || decryptedKey || '',
        });
    } catch {
        try {
            return normalizeConfig({}, { apiUrl: process.env.NIVAS_API_URL || '', printKey: process.env.NIVAS_PRINT_KEY || '' });
        } catch {
            return { apiUrl: '', printKey: '', stations: null, virtualPrinters: null };
        }
    }
}
function saveConfig(cfg) {
    try {
        let rawExisting = {};
        try { rawExisting = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { rawExisting = {}; }
        const existing = loadConfig();
        const normalized = normalizeConfig(cfg, existing);
        // Pairing key never lands in the JSON when the OS keychain can hold it.
        // If safeStorage is temporarily unavailable and the user did not supply a
        // replacement key, preserve the existing encrypted blob instead of wiping it.
        const encryptedKey = encryptSecret(normalized.printKey);
        const persisted = {
            apiUrl: normalized.apiUrl,
            stations: normalized.stations,
            virtualPrinters: normalized.virtualPrinters,
        };
        if (encryptedKey) {
            persisted.printKeyEnc = encryptedKey;
        } else if (!normalized.printKey && rawExisting.printKeyEnc) {
            persisted.printKeyEnc = rawExisting.printKeyEnc;
        } else if (normalized.printKey) {
            persisted.printKey = normalized.printKey;
        }
        writePrivateFileAtomic(CONFIG_FILE, JSON.stringify(persisted, null, 2));
        return { ok: true };
    } catch (e) {
        log(`config save error: ${(e && e.message) || 'invalid configuration'}`);
        return { ok: false, error: (e && e.message) || 'Configuration could not be saved' };
    }
}
/** Whether Nivas takes the code, so that a typing mistake never replaces a connection that works. */
async function testConfig(cfg) {
    let normalized;
    try { normalized = normalizeConfig(cfg, loadConfig()); }
    catch (e) { return { ok: false, error: e.message }; }
    if (!normalized.apiUrl || !normalized.printKey) return { ok: false, error: 'Paste the connection code from Nivas.' };
    try {
        const res = await bridgeRequest(normalized.apiUrl, '/ping', {
            headers: { 'x-print-key': normalized.printKey }, signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) return { ok: false, error: whyRefused(res.status) };
        return checkPing(await res.json().catch(() => null));
    } catch (e) {
        log(`connect error: ${(e && e.message) || e}`);
        return { ok: false, error: 'Nivas cannot be reached. Check the internet of this computer, and that the code was copied completely.' };
    }
}

function whyRefused(status) {
    if (status === 401 || status === 403) return 'Nivas does not know this code. Copy it again in the settings, under Printers.';
    if (status === 404) return 'That website is not Nivas. Use the address where you open Nivas.';
    if (status === 429) return 'That was too often. Wait a minute, then try again.';
    return 'Nivas is not answering right now. Try again in a few minutes.';
}

function log(msg) {
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    try {
        // Rotate: if log file exceeds 5MB, archive with timestamp and start fresh.
        // Keep last LOG_MAX_ARCHIVES files so error-loop root causes survive.
        try {
            const stats = fs.statSync(LOG_FILE);
            if (stats.size > LOG_MAX_BYTES) {
                const ts = new Date().toISOString().replace(/[:.]/g, '-');
                const archive = LOG_FILE.replace(/\.log$/, `.${ts}.log`);
                fs.renameSync(LOG_FILE, archive);
                // Prune old archives: keep newest LOG_MAX_ARCHIVES
                const dir = path.dirname(LOG_FILE);
                const base = path.basename(LOG_FILE, '.log');
                const archives = fs.readdirSync(dir)
                    .filter(f => f.startsWith(base + '.') && f.endsWith('.log') && f !== path.basename(LOG_FILE))
                    .sort().reverse();
                for (const old of archives.slice(LOG_MAX_ARCHIVES)) {
                    try { fs.unlinkSync(path.join(dir, old)); } catch { /* ignore */ }
                }
            }
        } catch { /* file may not exist yet - ok */ }
        fs.appendFileSync(LOG_FILE, line);
    } catch { /* ignore */ }
    // eslint-disable-next-line no-console
    console.log('[nivas-bridge]', msg);
}

// ---- Local security token ----------------------------------------------
// Generates a random token on first run. Non-browser clients (scripts, CLI
// tools) must read this file and pass it as x-bridge-token header. Browser
// clients are still authenticated by Origin.
function getOrCreateToken() {
    try {
        if (fs.existsSync(TOKEN_FILE)) {
            try { fs.chmodSync(TOKEN_FILE, 0o600); } catch { /* Windows ACLs govern access */ }
            return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
        }
        const token = crypto.randomBytes(32).toString('hex');
        writePrivateFileAtomic(TOKEN_FILE, token);
        return token;
    } catch { return null; }
}

// ---- Sound notifications -----------------------------------------------
// Beep on print failure using Electron shell.beep() or system notification.
function beep() {
    try { shell.beep(); } catch { /* ignore */ }
}

// ---- Software updates -------------------------------------------------
let updateWindow = null;
let updateCheckTimer = null;
let firstCheckTimer = null;
let previousPhase;
const mode = !app.isPackaged ? 'development'
    : process.env.NIVAS_ENABLE_AUTO_UPDATE === 'false' ? 'managed'
    : process.platform === 'darwin' && !require('../package.json').notarizedRelease ? 'manual'
    : process.platform === 'linux' && !process.env.APPIMAGE ? 'manual' : 'enabled';

const updates = createUpdates({
    version: VERSION, updater: autoUpdater, mode, log,
    isPrinting: () => printQueue.isBusy() || !!pollerHandle?.isBusy(),
    pausePrinting: () => { printQueue.setPaused(true); pollerHandle?.stop(); },
    resumePrinting: () => { printQueue.setPaused(false); startQueuePoller(); },
    notify(state) {
        if (updateWindow && !updateWindow.isDestroyed()) updateWindow.webContents.send('updates:state', state);
        if (previousPhase !== state.phase) refreshTray();
        if (state.phase === 'ready' && previousPhase === 'verifying' && !updateWindow) {
            tellPerson({ title: 'Print Bridge ' + state.next + ' is ready', content: 'It installs between two prints and takes a minute.', open: openUpdates });
        }
        previousPhase = state.phase;
    },
});

function openUpdates() {
    if (updateWindow && !updateWindow.isDestroyed()) {
        if (updateWindow.isMinimized()) updateWindow.restore();
        updateWindow.show();
        updateWindow.focus();
        return;
    }
    updateWindow = new BrowserWindow({
        ...sizeOnScreen(460, 436), minWidth: 355, minHeight: 340, show: false, autoHideMenuBar: true,
        title: 'Updates', backgroundColor: groundColour(),
        webPreferences: { preload: path.join(__dirname, 'update-preload.js'), sandbox: true,
            nodeIntegration: false, contextIsolation: true, webSecurity: true },
    });
    updateWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    updateWindow.webContents.on('will-navigate', event => event.preventDefault());
    updateWindow.once('ready-to-show', () => updateWindow?.show());
    updateWindow.on('closed', () => { updateWindow = null; });
    updateWindow.loadFile(path.join(__dirname, 'update-window.html'));
    if (updates.state().phase === 'idle') void updates.check();
}

ipcMain.handle('updates:command', (event, command) => {
    if (!updateWindow || event.sender !== updateWindow.webContents ||
        event.senderFrame !== updateWindow.webContents.mainFrame) throw new Error('Unauthorized update window');
    if (command === 'check') void updates.check();
    else if (command === 'install') void updates.install();
    else if (command === 'later') updates.later();
    else if (command === 'manual' && mode === 'manual') void shell.openExternal(releasePage);
    else if (command !== 'status') throw new Error('Unknown update action');
    return updates.state();
});

function startUpdateChecker() {
    if (mode !== 'enabled') return;
    // Spread checks from hotel PCs that start together after an outage.
    firstCheckTimer = setTimeout(() => void updates.check(), 15000 + Math.random() * 45000);
    updateCheckTimer = setInterval(() => void updates.check(), UPDATE_CHECK_INTERVAL_MS);
}

// ---- Autostart (start at login) ----------------------------------------
const LINUX_AUTOSTART = path.join(os.homedir(), '.config', 'autostart', 'nivas-print-bridge.desktop');

function getAutoStart() {
    if (process.platform === 'linux') return fs.existsSync(LINUX_AUTOSTART);
    return app.getLoginItemSettings({ args: [AT_LOGIN] }).openAtLogin;
}
/** Versions before 2.11 started at login like by hand, and would open their window every morning. */
function renewAutoStart() {
    if (process.platform === 'linux') { if (getAutoStart()) setAutoStart(true); return; }
    if (process.platform !== 'win32' || getAutoStart()) return;
    const old = app.getLoginItemSettings();
    // Switched off in the settings of Windows stays switched off.
    if (old.openAtLogin && old.executableWillLaunchAtLogin !== false) setAutoStart(true);
}
function startedAtLogin() {
    return process.argv.includes(AT_LOGIN) || (process.platform === 'darwin' && app.getLoginItemSettings().wasOpenedAtLogin);
}
function setAutoStart(enabled) {
    if (process.platform === 'linux') {
        try {
            if (enabled) {
                fs.mkdirSync(path.dirname(LINUX_AUTOSTART), { recursive: true });
                const exec = (process.env.APPIMAGE || process.execPath).replace(/"/g, '\\"');
                fs.writeFileSync(LINUX_AUTOSTART,
                    `[Desktop Entry]\nType=Application\nName=Nivas Print Bridge\nExec="${exec}" ${AT_LOGIN}\nX-GNOME-Autostart-enabled=true\nTerminal=false\n`);
            } else if (fs.existsSync(LINUX_AUTOSTART)) {
                fs.unlinkSync(LINUX_AUTOSTART);
            }
        } catch (e) { log(`autostart error: ${e.message}`); }
    } else {
        app.setLoginItemSettings({ openAtLogin: enabled, args: [AT_LOGIN] });
    }
}

// ---- Tray --------------------------------------------------------------
const icons = {};
/** Electron takes the sharper file beside it (…@2x.png) by itself on a dense screen. */
const trayIcon = (name) => (icons[name] ??= nativeImage.createFromPath(path.join(__dirname, '..', 'assets', `${name}.png`)));

const standing = () => summarise({ queue: queueStatus, printers: lastStatuses });
const needsHand = ({ tone }) => tone === 'bad' || tone === 'warn';

/** A note beside the clock. Pressing it opens what it is about. */
let openFromNote = () => openMainWindow();
function tellPerson({ title, content, open = () => openMainWindow() }) {
    openFromNote = open;
    if (process.platform === 'win32') tray?.displayBalloon({ icon: path.join(__dirname, '..', 'assets', 'icon.png'), iconType: 'custom', title, content });
    else if (Notification.isSupported()) {
        const note = new Notification({ title, body: content });
        note.on('click', () => openFromNote());
        note.show();
    }
}
const notice = createNotice({ tell: (words) => { if (!debugWindow?.isFocused()) tellPerson(words); } });

function buildMenu() {
    const now = standing();
    const { phase, next } = updates.state();
    const printers = queueStatus.configured ? lastStatuses.filter((s) => !s.virtual) : [];
    const mustConnect = !queueStatus.configured || queueStatus.problem === 'refused';
    return Menu.buildFromTemplate([
        { label: now.headline, enabled: false },
        ...printers.map((s) => ({ label: `${s.name || 'Printer'}: ${stateOf(s).label.toLowerCase()}`, enabled: false })),
        { type: 'separator' },
        { label: 'Open Print Bridge', click: () => openMainWindow() },
        ...(mustConnect ? [{ label: `${connection(queueStatus).button}…`, click: () => openConfigWindow() }] : []),
        ...(phase === 'ready' ? [{ label: `Install version ${next}…`, click: () => openUpdates() }] : []),
        { label: 'Settings', click: () => openMainWindow('/settings') },
        { type: 'separator' },
        { label: 'Restart Print Bridge', click: () => { void restartServer().then(() => startQueuePoller()); } },
        { label: 'Quit Print Bridge…', click: () => void quit() },
    ]);
}

async function quit() {
    const { response } = await dialog.showMessageBox({
        type: 'warning', title: 'Print Bridge', message: 'Quit Print Bridge?',
        detail: 'Bills and kitchen tickets do not print until it is started again.',
        buttons: ['Quit', 'Keep printing'], defaultId: 1, cancelId: 1, noLink: true,
    });
    if (response === 0) app.quit();
}

let shownMenu = '';
function refreshTray() {
    if (!tray) return;
    const now = standing();
    notice.update(now);
    const { phase, next } = updates.state();
    // A menu that is open closes when it is replaced, and Nivas answers every few seconds.
    const shows = JSON.stringify([now, queueStatus, phase, next, lastStatuses.map((s) => [s.name, stateOf(s).label])]);
    if (shows === shownMenu) return;
    shownMenu = shows;
    tray.setImage(trayIcon(needsHand(now) || !queueStatus.configured ? 'tray-alert' : 'tray'));
    tray.setToolTip(`Print Bridge\n${now.headline}`.slice(0, 120));
    tray.setContextMenu(buildMenu());
}

// ---- Server lifecycle --------------------------------------------------
let starting = null;
const startBridge = () => (starting ??= launchBridge().finally(() => { starting = null; }));
async function launchBridge() {
    try {
        // Register paper simulators from config
        const cfg = loadConfig();
        const vp = require('./virtual-printer');
        if (cfg.virtualPrinters) {
            const registered = vp.registerFromConfig(cfg.virtualPrinters);
            for (const [ip, info] of registered) {
                log(`Virtual printer: ${info.name} → ${ip} (${info.paperWidth}mm)`);
            }
        }
        // Allow virtual-printer module to persist runtime changes to config
        vp.setConfigSaveFn((partial) => {
            const existing = loadConfig();
            saveConfig({ ...existing, ...partial });
        });
        debugAccessToken = getOrCreateToken();
        serverHandle = await startServer({
            port: BRIDGE_PORT,
            log,
            onStatus: (statuses) => { lastStatuses = statuses; refreshTray(); },
            onPrintResult: (ok, error) => { if (!ok) beep(); },
            onDebugToggle: () => { refreshTray(); },
            // The configured backend URL seeds the WS/CORS origin allow-list so the
            // hotel's web app can drive the LAN relay (its registrable domain is
            // trusted); the bridge never gates on the printer pairing key (the browser can't
            // send it). See buildAllowedHosts() in server.js.
            apiUrl: loadConfig().apiUrl || null,
            localToken: debugAccessToken,
            getStations: () => loadConfig().stations,
            getQueueStatus: () => queueStatus,
            getPrinters: () => pollerHandle?.about().printers || [],
            getWaiting: () => pollerHandle?.waiting() || [],
            getRecent: () => pollerHandle?.recent() || [],
            getTrouble: (address) => pollerHandle?.troubleAt(address) || null,
            getAbout: () => ({
                hotelName: pollerHandle?.about().hotelName,
                update: updates.state().phase === 'ready' ? updates.state().next : null,
                found: pollerHandle?.found() || null,
                isSearching: !!pollerHandle?.isSearching(),
            }),
            getSettings: () => ({
                host: hostOf(loadConfig().apiUrl), computerName: computer.get().name, startsWithComputer: getAutoStart(),
            }),
            onSettings: ({ computerName, startWithComputer }) => {
                if (computerName !== undefined) computer.rename(computerName);
                if (startWithComputer !== undefined) setAutoStart(startWithComputer);
                return { computerName: computer.get().name, startsWithComputer: getAutoStart() };
            },
            onSearch: () => void pollerHandle?.search(),
            onOpen: (what) => ({ connect: openConfigWindow, updates: openUpdates, log: () => void shell.openPath(LOG_FILE) })[what](),
        });
        log(`Bridge started on :${BRIDGE_PORT}`);
        // Advertise via mDNS so the web app can auto-discover the bridge
        try {
            const { Bonjour } = require('bonjour-service');
            mdnsService = new Bonjour();
            mdnsService.publish({ name: 'nivas-print-bridge', type: 'http', port: BRIDGE_PORT, txt: { version: VERSION } });
            log('mDNS service advertised');
        } catch (e) { log(`mDNS advertise failed: ${e.message}`); }
    } catch (err) {
        log(`Failed to start bridge: ${err && err.message}`);
        dialog.showErrorBox('Print Bridge cannot print',
            err && err.code === 'EADDRINUSE'
                ? 'Another program on this computer is in its place, probably an older Print Bridge. Close that one, then start Print Bridge again.'
                : `Restart this computer. If it happens again, tell Nivas support: ${(err && err.message) || 'unknown'}`);
    }
    refreshTray();
}
function stopMdns() {
    if (!mdnsService) return;
    const svc = mdnsService;
    mdnsService = null;
    try { svc.unpublishAll(); } catch { /* ignore */ }
    try { typeof svc.destroy === 'function' && svc.destroy(); } catch { /* ignore */ }
}

async function restartServer() {
    stopMdns();
    const prev = serverHandle;
    serverHandle = null;
    try { if (prev) await prev.close(); } catch { /* ignore */ }
    lastStatuses = [];
    await startBridge();
}

// ---- Print-queue poller lifecycle --------------------------------------
function startQueuePoller() {
    try { pollerHandle && pollerHandle.stop(); } catch { /* ignore */ }
    pollerHandle = startPoller({
        getConfig: loadConfig,
        log,
        onStatus: (s) => { queueStatus = s || {}; refreshTray(); },
        getComputer: () => ({ ...computer.get(), version: VERSION }),
        getPrinters: () => lastStatuses.filter((s) => !s.virtual),
        findPrinters: () => findTicketPrinters(),
    });
}

const hostOf = (address) => { try { return new URL(address).host; } catch { return ''; } };
/** A small laptop with large text has less room than a window would like. */
function sizeOnScreen(width, height) {
    const { width: across, height: down } = screen.getPrimaryDisplay().workAreaSize;
    return { width: Math.min(width, across - 16), height: Math.min(height, down - 48) };
}
const groundColour = () => (nativeTheme.shouldUseDarkColors ? '#0E1116' : '#F4F6F9');

async function openMainWindow(route = '/status') {
    // Without its server the window would stay white. Starting it says what is wrong.
    if (!serverHandle) await (starting ?? restartServer());
    if (!serverHandle || !debugAccessToken) return;
    if (debugWindow && !debugWindow.isDestroyed()) {
        // One tool window: switch it to the page asked for.
        const want = `http://127.0.0.1:${BRIDGE_PORT}${route}`;
        if (!debugWindow.webContents.getURL().startsWith(want)) debugWindow.loadURL(want);
        if (debugWindow.isMinimized()) debugWindow.restore();
        debugWindow.show();
        debugWindow.focus();
        return;
    }
    const debugSession = session.fromPartition('nivas-print-debug');
    debugSession.webRequest.onBeforeSendHeaders({ urls: [`http://127.0.0.1:${BRIDGE_PORT}/*`, `http://localhost:${BRIDGE_PORT}/*`] }, (details, callback) => {
        callback({ requestHeaders: { ...details.requestHeaders, 'x-debug-token': debugAccessToken, 'x-bridge-token': debugAccessToken } });
    });
    debugWindow = new BrowserWindow({
        ...sizeOnScreen(1120, 760), minWidth: 480, minHeight: 400,
        title: 'Print Bridge', autoHideMenuBar: true, backgroundColor: groundColour(),
        webPreferences: { session: debugSession, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
    });
    debugWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // The pages of the bridge link to each other; anything else stays blocked.
    const ownPages = new Set(['/status', '/debug', '/settings', '/virtual']);
    debugWindow.webContents.on('will-navigate', (event, target) => {
        try {
            const u = new URL(target);
            const ownHost = (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && Number(u.port) === Number(BRIDGE_PORT);
            if (ownHost && ownPages.has(u.pathname.replace(/\/$/, ''))) return;
        } catch { /* fall through to block */ }
        event.preventDefault();
    });
    debugWindow.loadURL(`http://127.0.0.1:${BRIDGE_PORT}${route}`);
    debugWindow.on('closed', () => { debugWindow = null; });
}

// ---- Config window -----------------------------------------------------
function openConfigWindow() {
    if (configWindow && !configWindow.isDestroyed()) { configWindow.show(); configWindow.focus(); return; }
    configWindow = new BrowserWindow({
        ...sizeOnScreen(520, 640), useContentSize: true, minWidth: 380, minHeight: 360, minimizable: false, maximizable: false,
        title: 'Connect to Nivas', autoHideMenuBar: true, backgroundColor: groundColour(),
        webPreferences: {
            preload: path.join(__dirname, 'config-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
        },
    });
    configWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    configWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    configWindow.loadFile(path.join(__dirname, 'config-window.html'));
    configWindow.on('closed', () => { configWindow = null; });
}

function isConfigWindowSender(event) {
    return !!configWindow && event.sender === configWindow.webContents && event.senderFrame === configWindow.webContents.mainFrame;
}
ipcMain.handle('config:load', (event) => {
    if (!isConfigWindowSender(event)) throw new Error('Unauthorized settings window');
    const config = loadConfig();
    // The key can be replaced from the window, never read.
    return { apiUrl: config.apiUrl, hasPrintKey: !!config.printKey, isRefused: queueStatus.problem === 'refused', hotelName: pollerHandle?.about().hotelName || null };
});
ipcMain.handle('config:printers', (event) => {
    if (!isConfigWindowSender(event)) throw new Error('Unauthorized settings window');
    openMainWindow();
    configWindow.close();
});
ipcMain.handle('config:save', async (event, form) => {
    if (!isConfigWindowSender(event)) throw new Error('Unauthorized settings window');
    // Check before saving, so a typo never replaces a working pairing.
    const cfg = readForm(form);
    const check = await testConfig(cfg);
    if (!check.ok) return check;
    const saved = saveConfig(cfg);
    if (!saved.ok) return saved;
    saved.hotelName = check.hotelName || null;
    // Restart the server too: the saved apiUrl seeds the origin allow-list, so it
    // must take effect now rather than only after the next launch (otherwise the
    // LAN relay's allowed origins would silently lag a freshly pasted Nivas account address).
    await restartServer();
    startQueuePoller();
    return saved;
});

process.on('uncaughtException', (err) => {
    log(`Uncaught exception: ${(err && (err.stack || err.message)) || err}`);
});
process.on('unhandledRejection', (reason) => {
    log(`Unhandled rejection: ${(reason && (reason.stack || reason.message)) || reason}`);
});

// ---- App boot ----------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    // Started once more: the person looks for its window.
    app.on('second-instance', () => openMainWindow());

    if (app.dock) app.dock.hide(); // macOS: tray-only, no dock icon

    app.whenReady().then(() => {
        // First run: enable start-at-login by default so it's "always on".
        app.setAppUserModelId('com.nivas.printbridge'); // Windows names the notes beside the clock after it
        computer = openComputer(COMPUTER_FILE);
        const seedFlag = path.join(app.getPath('userData'), '.autostart-seeded');
        if (!fs.existsSync(seedFlag)) {
            setAutoStart(true);
            try { fs.writeFileSync(seedFlag, '1'); } catch { /* ignore */ }
        } else renewAutoStart();
        const { apiUrl, printKey } = loadConfig();
        queueStatus = { configured: !!(apiUrl && printKey), connected: false };
        tray = new Tray(trayIcon('tray'));
        refreshTray();
        tray.on('balloon-click', () => openFromNote());
        tray.on('click', () => (process.platform === 'darwin' ? tray.popUpContextMenu() : openMainWindow()));
        setDrawer(drawText, log);
        startQueuePoller();
        startUpdateChecker();
        void startBridge().then(() => {
            if (!queueStatus.configured) openConfigWindow();
            else if (serverHandle && !startedAtLogin()) void openMainWindow();
        });
    });

    // Keep running in the tray when there are no windows.
    app.on('window-all-closed', (e) => { e.preventDefault && e.preventDefault(); });
    app.on('before-quit', () => {
        clearTimeout(firstCheckTimer);
        notice.stop();
        updates.stop();
        if (updateCheckTimer) { clearInterval(updateCheckTimer); updateCheckTimer = null; }
        stopMdns();
        try { serverHandle && serverHandle.close(); } catch { /* ignore */ }
        try { pollerHandle && pollerHandle.stop(); } catch { /* ignore */ }
        try { printQueue.clear(); } catch { /* ignore */ }
        try { DebugStore.flush(); } catch { /* ignore */ }
    });
}
