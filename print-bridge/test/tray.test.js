'use strict';
// The whole tray program with a stand-in for Electron: no window, no port, no printer, its own empty folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CODE = `https://app.hotel.example#pbk_${'a'.repeat(40)}`;
const ARGV = process.argv;
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(t, { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nivas-tray-')), argv = [] } = {}) {
    process.env.NIVAS_DEBUG_DIR = dir;
    process.env.HOME = dir; // Linux keeps what starts at login in there
    const it = { dir, windows: [], handlers: {}, notes: [], questions: [], opened: [], logins: [], quit: 0, answer: 1 };
    class Win extends EventEmitter {
        constructor(options) {
            super();
            Object.assign(this, { options, at: '' });
            this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, getURL: () => this.at, send() {}, mainFrame: {} });
            it.windows.push(this);
        }
        isDestroyed() { return !!this.gone; } isFocused() { return false; } isMinimized() { return false; }
        loadURL(url) { this.at = url; } loadFile(file) { this.at = path.basename(file); } show() {} focus() {} setMenu() {} removeMenu() {}
        close() { this.gone = true; this.emit('closed'); }
    }
    const app = Object.assign(new EventEmitter(), {
        getPath: () => dir, getVersion: () => '2.11.0', isPackaged: false, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
        getLoginItemSettings: () => ({ openAtLogin: !!it.logins.at(-1)?.openAtLogin }), setLoginItemSettings: (item) => it.logins.push(item), setAppUserModelId() {}, quit() { it.quit++; },
    });
    class Tray extends EventEmitter {
        constructor() { super(); it.tray = this; }
        setToolTip(tip) { it.tip = tip; } setContextMenu(menu) { it.menu = menu; } setImage(image) { it.image = image; } popUpContextMenu() {} displayBalloon(note) { it.notes.push(note); }
    }
    const electron = {
        app, Tray, BrowserWindow: Win, Menu: { buildFromTemplate: (items) => items, setApplicationMenu() {} },
        nativeImage: { createFromPath: (file) => path.basename(file) }, shell: { openPath: (file) => it.opened.push(path.basename(file)), openExternal: (url) => it.opened.push(url) },
        dialog: { showErrorBox() {}, showMessageBox: async (question) => { it.questions.push(question); return { response: it.answer }; } },
        ipcMain: { handle: (name, run) => { it.handlers[name] = run; }, on() {} }, nativeTheme: { shouldUseDarkColors: false }, Notification: { isSupported: () => false },
        screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 911, height: 464 } }) }, // 1366 by 768 at 150 %
        session: { fromPartition: () => ({ webRequest: { onBeforeSendHeaders() {} } }) }, safeStorage: { isEncryptionAvailable: () => false },
    };
    const standIns = {
        electron,
        'electron-updater': { autoUpdater: Object.assign(new EventEmitter(), { logger: null, checkForUpdates: async () => {} }) },
        './server': { startServer: async (options) => { it.server = options; return { close: async () => {} }; } },
        './poller': { startPoller: (options) => {
            it.poller = options;
            const { printKey } = options.getConfig();
            setTimeout(() => options.onStatus({ configured: !!printKey, connected: !!printKey }), 5);
            return { stop() {}, search() {}, isBusy: () => false, isConnected: () => true, waiting: () => [], recent: () => [], found: () => null, isSearching: () => false, troubleAt: () => null, about: () => ({ hotelName: 'Hotel Himalaya', printers: [{ name: 'Kitchen', ip: '10.0.0.5', port: 9100 }] }) };
        } },
    };
    const load = Module._load, realFetch = global.fetch;
    Module._load = function (name, ...rest) { return standIns[name] ?? load.call(this, name, ...rest); };
    process.argv = [...ARGV, ...argv];
    global.fetch = async () => Response.json({ data: { ok: true, hotelName: 'Hotel Himalaya' } });
    const main = require.resolve('../src/main.js');
    delete require.cache[main];
    require(main);
    t.after(() => { app.emit('before-quit', { preventDefault() {} }); app.emit('will-quit', { preventDefault() {} }); Module._load = load; process.argv = ARGV; global.fetch = realFetch; fs.rmSync(dir, { recursive: true, force: true }); });
    await wait(80);
    it.labels = () => it.menu.map(({ label }) => label ?? '--');
    it.page = () => it.windows.findLast((window) => !window.gone)?.at.replace(/^http:\/\/[^/]+/, '');
    it.press = (label) => it.menu.find((item) => item.label?.startsWith(label)).click();
    it.connect = async () => {
        const { webContents } = it.windows.at(-1);
        const result = await it.handlers['config:save']({ sender: webContents, senderFrame: webContents.mainFrame }, { code: CODE });
        await wait();
        return result;
    };
    return it;
}

test('day one: the connect window opens by itself, and one code is enough', async (t) => {
    const it = await start(t);
    assert.equal(it.page(), 'config-window.html');
    assert.equal(it.image, 'tray-alert.png');
    assert.ok(it.labels().includes('Connect to Nivas…'));
    assert.equal((await it.connect()).ok, true);
    assert.equal(it.image, 'tray.png');
    assert.ok(!it.labels().some((label) => /Connect to Nivas/.test(label)));
    if (process.platform === 'linux') assert.match(fs.readFileSync(path.join(it.dir, '.config/autostart/nivas-print-bridge.desktop'), 'utf8'), /^Exec=".+" --at-login$/m);
    else assert.deepEqual(it.logins.at(-1), { openAtLogin: true, args: ['--at-login'] });
    // No code, no key in what the menu, the tip or the log say.
    const log = fs.readdirSync(it.dir).filter((file) => file.endsWith('.log')).map((file) => fs.readFileSync(path.join(it.dir, file), 'utf8')).join('');
    assert.doesNotMatch(JSON.stringify([it.menu, it.tip]) + log, /pbk_/);
    await assert.rejects(async () => it.handlers['config:load']({ sender: {}, senderFrame: {} }));
});

test('every window is locked down and fits a small screen with large text', async (t) => {
    const it = await start(t);
    await it.connect();
    it.press('Settings'); await wait();
    assert.equal(it.page(), '/settings');
    it.server.onOpen('connect'); it.server.onOpen('updates'); it.server.onOpen('log');
    assert.equal(it.opened.length, 1);
    assert.ok(it.windows.length >= 3);
    for (const { options } of it.windows) {
        const { contextIsolation, nodeIntegration, sandbox } = options.webPreferences;
        assert.deepEqual([contextIsolation, !!nodeIntegration, sandbox], [true, false, true]);
        assert.ok(options.width <= 911 && options.height <= 464, `${options.title} is ${options.width} by ${options.height}`);
    }
});

test('a printer that is off turns the icon and the menu, and quitting is asked first', async (t) => {
    const it = await start(t);
    await it.connect();
    it.server.onStatus([{ ip: '10.0.0.5', port: 9100, name: 'Kitchen', online: false }]);
    assert.equal(it.image, 'tray-alert.png');
    assert.match(it.tip, /Kitchen/);
    assert.ok(it.labels().includes('Kitchen: not answering'));
    const { menu } = it;
    it.server.onStatus([{ ip: '10.0.0.5', port: 9100, name: 'Kitchen', online: false }]);
    assert.equal(it.menu, menu, 'an open menu is not replaced when nothing changed');
    it.press('Quit'); await wait();
    assert.equal(it.quit, 0);
    it.answer = 0;
    it.press('Quit'); await wait();
    assert.equal(it.quit, 1);
    assert.match(it.questions[0].detail, /do not print until/);
});

test('after a restart it starts quietly, and opened by hand it shows how printing stands', async (t) => {
    const first = await start(t);
    await first.connect();
    const quiet = await start(t, { dir: first.dir, argv: ['--at-login'] });
    assert.equal(quiet.windows.length, 0);
    const byHand = await start(t, { dir: first.dir });
    assert.equal(byHand.page(), '/status');
});
