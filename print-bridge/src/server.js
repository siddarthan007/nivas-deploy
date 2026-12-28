'use strict';

// The bridge server: a local HTTP + WebSocket endpoint the browser talks to.
//   - WS  : print jobs (KOT / INVOICE / TEST), printer SUBSCRIBE, PING.
//   - HTTP: /status, /discover, /health  (CORS-open to the web app only-ish).
// Jobs to the SAME printer are serialised (a printer can't interleave two
// tickets); different printers print in parallel. Subscribed printers are
// polled and their online/offline state is broadcast to every client.

const { renderStatusPage, renderBody, renderSettingsPage, bar } = require('./status-page');
const http = require('http');
const { WebSocketServer } = require('ws');
const { discoverPrinters, isLocalSubnetIp } = require('./discovery');
const { printKot, printInvoice, printFolioInvoice, printTest, printGuestPin, printEvReceipt } = require('./render');
const printQueue = require('./queue');
const { DebugStore } = require('./debug-store');
const { renderJobToHtml } = require('./debug-render');
const virtualPrinter = require('./virtual-printer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const { NUMBERED, PRINT_TYPES, validatePrintJob } = require('./protocol');
const { checkPrinter } = require('./printer-link');

const VERSION = require('../package.json').version || '0.0.0';
const STATUS_INTERVAL_MS = 8000;
// 12s bound for the passive discover path. Was 8s, which was too tight for the
// IP-scan fallback (kicked in automatically when mDNS found nothing - common on
// Windows): a /24 sweep at concurrency 10 with up-to-3s probe timeouts needs
// ~26 probe-batches to cover a silent subnet, and 8s cut it off mid-scan so
// "Scan" returned [] even though printers existed. 12s lets the fallback
// complete while still bounding the worst case the web client waits.
const DISCOVER_TIMEOUT_MS = 12000;      // bound a passive (mDNS + fallback) discover
const DEEP_SCAN_TIMEOUT_MS = 45000;     // bound an explicit deep subnet scan
const MAX_HTTP_BODY_BYTES = 64 * 1024;
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_CONFIRMATIONS_PER_CLIENT = 20;
const CONFIRMATION_TIMEOUT_MS = 60 * 1000;

function safeSecretEqual(candidate, expected) {
    if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
    const actual = Buffer.from(candidate);
    const wanted = Buffer.from(expected);
    return actual.length === wanted.length && crypto.timingSafeEqual(actual, wanted);
}

function readBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let tooLarge = false;
        req.on('data', c => {
            if (tooLarge) return;
            size += c.length;
            if (size > maxBytes) {
                tooLarge = true;
                reject(new Error('Request body too large'));
                req.resume();
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks).toString()); });
        req.on('error', reject);
    });
}

// ── Origin allow-listing ─────────────────────────────────────────────────────
// The browser relay can't carry a shared secret - the page never sees the print
// key and browsers can't set WebSocket headers - so we authenticate the page by
// its Origin instead. Browsers always send a truthful Origin on WS handshakes and
// fetches, so a random website can't forge the hotel's domain. `localhost` is
// always trusted (dev + same-machine tooling); the configured backend domain (and
// its registrable parent, since app.* and api.* usually share it), the built-in
// Nivas SaaS origin, and any NIVAS_WEB_ORIGINS entries cover real deployments.
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
    'com.np', 'org.np', 'net.np', 'edu.np', 'gov.np',
    'co.uk', 'org.uk', 'co.in', 'net.in', 'org.in',
    'com.au', 'net.au', 'co.jp', 'com.sg', 'com.my', 'co.nz',
]);
const SHARED_HOSTING_PARENTS = new Set([
    'vercel.app', 'netlify.app', 'onrender.com', 'herokuapp.com',
    'pages.dev', 'fly.dev', 'railway.app', 'github.io', 'workers.dev',
    'web.app', 'firebaseapp.com', 'ngrok-free.app', 'trycloudflare.com',
]);

function registrableParent(host) {
    const clean = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
    if (!clean || clean === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(clean) || clean.includes(':')) return null;
    const parts = clean.split('.').filter(Boolean);
    if (parts.length < 2) return null;
    const last2 = parts.slice(-2).join('.');
    if (MULTI_PART_PUBLIC_SUFFIXES.has(last2)) {
        return parts.length >= 3 ? parts.slice(-3).join('.') : null;
    }
    return last2;
}

function buildAllowedHosts(apiUrl) {
    const hosts = new Set();
    const add = (h, includeParent = false) => {
        if (!h) return;
        const x = String(h).toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
        if (!x) return;
        hosts.add(x);
        if (includeParent) {
            const parent = registrableParent(x);
            if (parent && !SHARED_HOSTING_PARENTS.has(parent)) {
                hosts.add(`*.${parent}`);
            }
        }
    };
    add('app.nivaspms.com'); // built-in Nivas SaaS web origin
    if (apiUrl) { try { add(new URL(apiUrl).hostname, true); } catch { /* ignore malformed url */ } }
    for (const e of String(process.env.NIVAS_WEB_ORIGINS || '').split(',')) {
        const v = e.trim();
        if (!v) continue;
        try { add(v.includes('://') ? new URL(v).hostname : v); } catch { add(v); }
    }
    return [...hosts];
}
// No page of the bridge may stand in a frame of a website, and only its own files run in it.
const PAGE = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const OWN_FILES = "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const NO_FRAMES = "frame-ancestors 'none'";
/** "localhost:9250". A website that points its own name at this computer is not that. */
function isOwnHost(host) {
    try { return isLocalhostHost(new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '')); } catch { return false; }
}
function isLocalhostHost(h) { return h === 'localhost' || h === 'app.localhost' || h === '127.0.0.1' || h === '::1'; }
function isOriginHostAllowed(host, allowedHosts) {
    const clean = String(host || '').toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
    if (!clean) return false;
    if (isLocalhostHost(clean)) return true;
    for (const entry of (allowedHosts || [])) {
        if (entry.startsWith('*.')) {
            const base = entry.slice(2);
            if (clean === base || clean.endsWith(`.${base}`)) return true;
        } else if (clean === entry) {
            return true;
        }
    }
    return false;
}

function startServer({ port = 9250, log = () => {}, onStatus = () => {}, onPrintResult = () => {}, onDebugToggle = () => {}, apiUrl = null, localToken = null, confirmMode = () => false, getStations = () => null, getQueueStatus = () => null, getPrinters = () => [], getWaiting = () => [], getRecent = () => [], getTrouble = () => null, getAbout = () => ({}), getSettings = () => ({}), onSettings = () => ({}), onSearch = () => {}, onOpen = () => {} } = {}) {
    // ws -> Set of subscription keys for that client.
    const clientSubscriptions = new Map();
    // ip:port -> what each printer answered last: those of the hotel, and those a page asks about.
    let answers = new Map();
    let lastLook = 0;
    let checking = null;
    // jobId -> original message, held while waiting for client CONFIRM_RES.
    const pendingConfirmations = new Map();
    let lastStatuses = [];
    let statusTimer = null;

    printQueue.setLogger(log);

    const allowedHosts = buildAllowedHosts(apiUrl);
    log(`Allowed web origins: ${allowedHosts.join(', ') || '(localhost only)'}`);

    // True when the page's Origin is trusted to send prints (see comment above).
    // Non-browser clients (no Origin) must present the local handshake token.
    function originAllowed(origin, req) {
        if (!origin) {
            // Non-browser client: require local token header (no fallback).
            if (localToken && req && safeSecretEqual(req.headers['x-bridge-token'], localToken)) return true;
            return false;
        }
        let host;
        try { host = new URL(origin).hostname.toLowerCase(); } catch { return false; }
        return isOriginHostAllowed(host, allowedHosts);
    }
    // Reflect an allowed Origin (never a blanket '*' once we know who's asking) so
    // credentialed fetches work across white-label domains without opening up to all.
    function corsFor(req) {
        const origin = req.headers.origin;
        return {
            'Access-Control-Allow-Origin': origin ? (originAllowed(origin, req) ? origin : 'null') : 'null',
            'Vary': 'Origin',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, x-bridge-token',
        };
    }

    // Gate for mutating / print-triggering / probe HTTP routes. CORS alone only
    // reflects the Origin header - it does not block non-preflighted requests - so
    // these routes reuse the same trust check as the WS handshake: an allow-listed
    // browser Origin, or a non-browser client presenting the local x-bridge-token.
    // Reject writes/probes from any other caller so a malicious page can't enqueue
    // prints or use the bridge as a port-probe oracle.
    function requireTrusted(req, res, cors) {
        if (originAllowed(req.headers.origin, req)) return true;
        res.writeHead(403, { 'Content-Type': 'application/json', ...cors });
        res.end(JSON.stringify({ error: 'Forbidden - origin not allowed.' }));
        return false;
    }

    /** Only the windows of Print Bridge carry its token. A browser, whatever page it shows, does not. */
    function requireWindow(req, res, cors) {
        if (localToken && safeSecretEqual(req.headers['x-bridge-token'], localToken)) return true;
        res.writeHead(403, { 'Content-Type': 'application/json', ...cors });
        res.end(JSON.stringify({ error: 'Open this in Print Bridge.' }));
        return false;
    }

    // Only allow the paper-detect probe to reach IPs on the host's own local
    // subnets, so it can't be turned into an arbitrary host:port reachability
    // oracle. IPv4 only - virtual/discovered printers all live on these ranges.
    function isAllowedPrinterEndpoint(ip, port) {
        const parsedPort = Number(port || 9100);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return false;
        return virtualPrinter.isVirtual(String(ip)) || isLocalSubnetIp(ip);
    }

    /** Every printer worth asking, once: those of the hotel and those an open page asks about. */
    function wanted() {
        const all = new Map();
        const add = ({ id, ip, port, name, prints }) => {
            const key = `${ip}:${port || 9100}`;
            if (!all.has(key) && isAllowedPrinterEndpoint(ip, port)) all.set(key, { id: id ?? key, ip, port: Number(port) || 9100, name, prints: prints || undefined });
        };
        for (const printer of getPrinters()) add(printer);
        for (const list of clientSubscriptions.values()) list.forEach(add);
        return all;
    }

    function subscribeClient(ws, printers) {
        const list = [];
        for (const p of (Array.isArray(printers) ? printers.slice(0, 64) : [])) {
            if (p && p.ip && isAllowedPrinterEndpoint(p.ip, p.port)) {
                list.push({ id: p.id ?? p.ip, ip: p.ip, port: p.port || 9100 });
            }
        }
        clientSubscriptions.set(ws, list);
    }

    function unsubscribeClient(ws) {
        clientSubscriptions.delete(ws);
    }

    const server = http.createServer(async (req, res) => {
        const cors = corsFor(req);
        try {
        if (!isOwnHost(req.headers.host)) { res.writeHead(421, { 'Content-Type': 'text/plain' }); return res.end('Not here'); }
        const url = new URL(req.url, `http://localhost:${port}`);
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

        // ── Print preview routes ────────────────────────────────────────────
        // BUG-NEW-6.4/6.20: every /debug/* route requires an X-Debug-Token header
        // matching NIVAS_PRINT_DEBUG_TOKEN (or the localToken passed to startServer
        // by the Electron main process). Without it, a LAN attacker reaching port
        // 9250 could replay prints, view job history, or clear logs. The HTML
        // viewer at /debug is also gated; the page must send the token via fetch.
        const debugToken = process.env.NIVAS_PRINT_DEBUG_TOKEN || (typeof localToken === 'string' ? localToken : null);
        const isDebugRoute = url.pathname === '/debug' || url.pathname === '/debug/' || url.pathname.startsWith('/debug/');
        if (isDebugRoute) {
            if (!debugToken) {
                res.writeHead(503, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Print preview tools are unavailable.' }));
            }
            const supplied = req.headers['x-debug-token'];
            if (!safeSecretEqual(supplied, debugToken)) {
                res.writeHead(401, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Print preview access was not authorized.' }));
            }
        }
        // Shared look for the bridge's own pages. Static, no secrets.
        if (['/bridge-ui.css', '/bridge-ui.js', '/status-window.js', '/settings-window.js'].includes(url.pathname) && req.method === 'GET') {
            try {
                const file = url.pathname.slice(1);
                const body = fs.readFileSync(path.join(__dirname, file));
                res.writeHead(200, { 'Content-Type': file.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
                return res.end(body);
            } catch {
                res.writeHead(404); return res.end();
            }
        }
        if (url.pathname === '/debug' || url.pathname === '/debug/') {
            try {
                const html = fs.readFileSync(path.join(__dirname, 'debug-page.html'), 'utf8')
                    .replace('<!-- bar -->', bar('history'));
                res.writeHead(200, { ...PAGE, 'Content-Security-Policy': NO_FRAMES });
                return res.end(html);
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                return res.end(`This page is not available: ${e.message}`);
            }
        }
        if (url.pathname === '/debug/jobs') {
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({
                enabled: DebugStore.isEnabled(),
                jobs: DebugStore.getAllJobs(),
            }));
        }
        if (url.pathname.startsWith('/debug/jobs/') && req.method === 'GET') {
            const id = url.pathname.split('/debug/jobs/')[1];
            const job = DebugStore.getJob(id);
            if (!job) {
                res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Job not found' }));
            }
            let html = null;
            let renderError = null;
            try {
                html = await renderJobToHtml(job);
            } catch (e) {
                renderError = e.message;
            }
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ job, html, renderError }));
        }
        if (url.pathname === '/debug/toggle' && req.method === 'POST') {
            let body = null;
            try {
                const raw = await readBody(req);
                if (raw && raw.trim()) body = JSON.parse(raw);
            } catch { body = null; }
            const nextState = body && typeof body.enabled === 'boolean'
                ? body.enabled
                : !DebugStore.isEnabled();
            const enabled = DebugStore.setEnabled(nextState);
            try { onDebugToggle(enabled); } catch { /* ignore */ }
            log(`Print preview capture ${enabled ? 'enabled' : 'disabled'}`);
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ enabled }));
        }
        if (url.pathname === '/debug/clear' && req.method === 'POST') {
            DebugStore.clearAll();
            log('Debug jobs cleared');
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ ok: true }));
        }
        if (url.pathname.startsWith('/debug/reprint/') && req.method === 'POST') {
            const id = url.pathname.split('/debug/reprint/')[1];
            const job = DebugStore.getJob(id);
            if (!job) {
                res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Job not found' }));
            }
            if (NUMBERED.has(job.type) && !virtualPrinter.isVirtual(job.ip)) {
                res.writeHead(409, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Print a bill again from Nivas. Its copies are numbered there.' }));
            }
            if (job.type === 'GUEST_PIN') {
                res.writeHead(409, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Print a PIN slip again from Nivas. The PIN is not kept here.' }));
            }
            try {
                const reprintPayload = { ...job.payload, reprint: true };
                const printJob = { type: job.type, ip: job.ip, port: job.port, paperWidth: job.paperWidth, payload: reprintPayload };
                await printQueue.enqueue(job.ip, () => handlePrint(printJob), printJob);
                log(`Reprinted ${job.type} -> ${job.ip}:${job.port}`);
                res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ ok: true }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: e.message }));
            }
        }
        if (url.pathname === '/debug/status') {
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({
                enabled: DebugStore.isEnabled(),
                jobCount: DebugStore.getAllJobs().length,
                filePath: DebugStore.getFilePath(),
            }));
        }

        // ── Print statistics ─────────────────────────────────────────────────
        if (url.pathname === '/debug/stats') {
            const jobs = DebugStore.getAllJobs();
            const now = Date.now();
            const today = new Date().setHours(0, 0, 0, 0);
            const todayJobs = jobs.filter(j => new Date(j.timestamp).getTime() >= today);
            const printed = jobs.filter(j => j.status === 'PRINTED');
            const failed = jobs.filter(j => j.status === 'FAILED');
            const byType = {};
            const byPrinter = {};
            const byDay = {};
            for (const j of jobs) {
                byType[j.type] = (byType[j.type] || 0) + 1;
                const pkey = `${j.ip}:${j.port}`;
                byPrinter[pkey] = byPrinter[pkey] || { total: 0, printed: 0, failed: 0 };
                byPrinter[pkey].total++;
                if (j.status === 'PRINTED') byPrinter[pkey].printed++;
                if (j.status === 'FAILED') byPrinter[pkey].failed++;
                const day = j.timestamp.slice(0, 10);
                byDay[day] = byDay[day] || { total: 0, printed: 0, failed: 0 };
                byDay[day].total++;
                if (j.status === 'PRINTED') byDay[day].printed++;
                if (j.status === 'FAILED') byDay[day].failed++;
            }
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({
                total: jobs.length,
                today: todayJobs.length,
                printed: printed.length,
                failed: failed.length,
                successRate: jobs.length > 0 ? (printed.length / jobs.length * 100).toFixed(1) : '100.0',
                byType,
                byPrinter,
                byDay,
            }));
        }

        // ── Paper width auto-detect ──────────────────────────────────────────
        if (url.pathname === '/detect-paper') {
            if (!requireTrusted(req, res, cors)) return;
            const ip = url.searchParams.get('ip');
            const port = parseInt(url.searchParams.get('port') || '9100', 10);
            if (!ip) {
                res.writeHead(400, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Missing ip parameter' }));
            }
            // Confine the probe to the host's own subnets so it can't be used as
            // an arbitrary reachability oracle against unrelated hosts/ports.
            if (!isLocalSubnetIp(ip)) {
                res.writeHead(400, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'ip must be on a local subnet' }));
            }
            try {
                const net = require('net');
                const client = new net.Socket();
                let settled = false;
                const result = await new Promise((resolve) => {
                    const timeout = setTimeout(() => {
                        if (settled) return; settled = true;
                        try { client.destroy(); } catch {}
                        // Timed out with no response - treat as unreachable rather
                        // than leaking that the socket didn't refuse (probe oracle).
                        resolve({ paperWidth: 80, detected: false, reachable: false });
                    }, 3000);
                    client.connect(port, ip, () => {
                        // Send ESC/POS GS I 1 - query printer model
                        try { client.write(Buffer.from([0x1D, 0x49, 0x01])); } catch {}
                    });
                    client.on('error', () => {
                        if (settled) return; settled = true;
                        clearTimeout(timeout);
                        try { client.destroy(); } catch {}
                        resolve({ paperWidth: 80, detected: false, reachable: false });
                    });
                    client.on('data', (data) => {
                        if (settled) return; settled = true;
                        clearTimeout(timeout);
                        try { client.destroy(); } catch {}
                        // Heuristic: 58mm printers typically return shorter model strings.
                        // Default to 80mm if unsure.
                        const modelLen = data ? data.length : 0;
                        const paperWidth = modelLen > 0 && modelLen < 10 ? 58 : 80;
                        resolve({ paperWidth, detected: true, reachable: true });
                    });
                });
                res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify(result));
            } catch (e) {
                res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ paperWidth: 80, detected: false, error: e.message }));
            }
        }

        // ── Printer grouping / stations ──────────────────────────────────────
        if (url.pathname === '/stations' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ stations: getStations() || {} }));
        }

        // ── Paper simulators ─────────────────────────────────────────────────
        if (url.pathname === '/virtual-printers' && req.method === 'GET') {
            if (!requireTrusted(req, res, cors)) return;
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ virtualPrinters: virtualPrinter.getAll() }));
        }

        if (url.pathname === '/virtual-printers' && req.method === 'POST') {
            if (!requireTrusted(req, res, cors)) return;
            let body;
            try { body = JSON.parse(await readBody(req)); } catch { body = {}; }
            if (!body.name) {
                res.writeHead(400, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Name is required' }));
            }
            const info = virtualPrinter.add(body.name, body.paperWidth || 80);
            if (!info) {
                res.writeHead(409, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'A virtual printer with this name already exists' }));
            }
            log(`Virtual printer added: ${info.name} → ${info.ip} (${info.paperWidth}mm)`);
            res.writeHead(201, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ virtualPrinter: { name: info.name, ip: info.ip, port: info.port, paperWidth: info.paperWidth } }));
        }

        if (url.pathname.startsWith('/virtual-printers/') && req.method === 'DELETE') {
            if (!requireTrusted(req, res, cors)) return;
            const ip = url.pathname.split('/')[2];
            const deleted = virtualPrinter.remove(ip);
            if (!deleted) {
                res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Virtual printer not found' }));
            }
            log(`Virtual printer removed: ${ip}`);
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({ ok: true }));
        }

        if (url.pathname.startsWith('/virtual-printers/test/') && req.method === 'POST') {
            if (!requireTrusted(req, res, cors)) return;
            const ip = url.pathname.split('/virtual-printers/test/')[1];
            const info = virtualPrinter.get(ip);
            if (!info) {
                res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Virtual printer not found' }));
            }
            try {
                await printQueue.enqueue(ip, () => printTest(ip, info.port, info.name, info.paperWidth), { type: 'TEST' });
                res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ ok: true }));
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: e.message }));
            }
        }

        if (url.pathname.startsWith('/virtual-printers/') && !url.pathname.includes('/test/') && req.method === 'GET') {
            if (!requireTrusted(req, res, cors)) return;
            const ip = url.pathname.split('/')[2];
            const info = virtualPrinter.getWithOutput(ip);
            if (!info) {
                res.writeHead(404, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: 'Virtual printer not found' }));
            }
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify(info));
        }

        // Dashboard page
        if (url.pathname === '/virtual' || url.pathname === '/virtual/') {
            if (!requireTrusted(req, res, cors)) return;
            try {
                const html = fs.readFileSync(path.join(__dirname, 'virtual-printers.html'), 'utf8')
                    .replace('<!-- bar -->', bar('sim'));
                res.writeHead(200, { ...PAGE, 'Content-Security-Policy': NO_FRAMES });
                return res.end(html);
            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                return res.end(`This page is not available: ${e.message}`);
            }
        }

        // A person opening the status page gets words; the web app's fetch
        // (Accept */*) and /health keep getting JSON.
        if (url.pathname === '/status' && /text\/html/.test(String(req.headers.accept || ''))) {
            // Someone looks: ask the printers now, not in half a minute.
            lastLook = Date.now();
            await Promise.race([pollStatuses(), new Promise((done) => setTimeout(done, 400))]).catch(() => {});
            const data = {
                printers: lastStatuses, queue: getQueueStatus(), waiting: getWaiting(), recent: getRecent(),
                stations: getStations(), ...getAbout(),
            };
            const html = url.searchParams.get('view') === 'fragment' ? renderBody(data) : renderStatusPage(data);
            res.writeHead(200, { ...PAGE, 'Content-Security-Policy': OWN_FILES });
            return res.end(html);
        }
        if (url.pathname === '/settings' && req.method === 'GET') {
            if (!requireWindow(req, res, cors)) return;
            res.writeHead(200, { ...PAGE, 'Content-Security-Policy': OWN_FILES });
            return res.end(renderSettingsPage({ version: VERSION, queue: getQueueStatus(), ...getAbout(), ...getSettings() }));
        }
        // What the pages of the bridge ask for: a test page, a look for printers, a setting, or another window.
        if (['/printers/test', '/printers/search', '/settings', '/open'].includes(url.pathname) && req.method === 'POST') {
            if (!requireWindow(req, res, cors)) return;
            const body = await readBody(req).then(JSON.parse).catch(() => ({}));
            const answer = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(value)); };
            if (url.pathname === '/open') {
                if (!['connect', 'updates', 'log'].includes(body.what)) return answer(400, { error: 'Nothing to open' });
                onOpen(body.what);
                return answer(200, { ok: true });
            }
            if (url.pathname === '/printers/search') { onSearch(); return answer(200, { ok: true }); }
            if (url.pathname === '/settings') {
                const { computerName, startWithComputer } = body || {};
                if (computerName !== undefined && (typeof computerName !== 'string' || !computerName.trim())) return answer(400, { error: 'Enter a name.' });
                if (startWithComputer !== undefined && typeof startWithComputer !== 'boolean') return answer(400, { error: 'Nothing was changed.' });
                return answer(200, onSettings({ computerName, startWithComputer }));
            }
            const printer = getPrinters().find((each) => each.ip === body.ip && Number(each.port || 9100) === Number(body.port));
            if (!printer) return answer(404, { error: 'This printer was removed in Nivas.' });
            const job = { type: 'TEST', ip: printer.ip, port: printer.port || 9100, paperWidth: printer.paperWidth || 80, name: printer.name, payload: { printerName: printer.name } };
            try {
                await printQueue.enqueue(printer.ip, () => handlePrint(job), job);
                return answer(200, { ok: true });
            } catch (err) {
                return answer(502, { error: (err && err.message) || 'The test page did not print.' });
            }
        }
        if (url.pathname === '/status' || url.pathname === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
            return res.end(JSON.stringify({
                status: 'running', version: VERSION, port,
                platform: process.platform, printers: lastStatuses,
            }));
        }
        if (url.pathname === '/discover') {
            if (!requireTrusted(req, res, cors)) return;
            try {
                const deepScan = url.searchParams.get('deepScan') === 'true';
                const printers = await discoverPrinters({ deepScan, deadlineMs: deepScan ? DEEP_SCAN_TIMEOUT_MS : DISCOVER_TIMEOUT_MS });
                res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify(printers));
            } catch (err) {
                res.writeHead(500, { 'Content-Type': 'application/json', ...cors });
                return res.end(JSON.stringify({ error: err && err.message }));
            }
        }
        res.writeHead(200, { 'Content-Type': 'text/plain', ...cors });
        res.end('Nivas Print Bridge - connect via WebSocket');
        } catch (err) {
            log(`HTTP handler error: ${(err && err.message) || err}`);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json', ...cors });
                res.end(JSON.stringify({ error: 'Internal bridge error' }));
            } else {
                try { res.end(); } catch { /* ignore */ }
            }
        }
    });

    const wss = new WebSocketServer({ server, maxPayload: MAX_WS_MESSAGE_BYTES, verifyClient: (info, cb) => {
        // Authenticate the browser by its Origin (it can't carry a token). A random
        // website hitting ws://localhost:9250 will present its own Origin and be
        // rejected; the hotel's web app (and localhost) is allowed. See
        // buildAllowedHosts() - set NIVAS_WEB_ORIGINS for white-label domains.
        const origin = info.req.headers.origin;
        if (originAllowed(origin, info.req)) { cb(true); return; }
        log(`WebSocket connection rejected - origin not allowed: ${origin || '(none)'}`);
        cb(false, 403, 'Forbidden');
    }});

    function broadcast(obj) {
        const data = JSON.stringify(obj);
        for (const client of wss.clients) {
            if (client.readyState === 1) { try { client.send(data); } catch { /* ignore */ } }
        }
    }

    /** One look at a time: a printer takes a single connection. */
    function pollStatuses() {
        checking ??= readStatuses().finally(() => { checking = null; });
        return checking;
    }

    async function readStatuses() {
        const list = [...wanted().entries()];
        const now = new Map(await Promise.all(list.map(async ([key, printer]) => {
            if (virtualPrinter.isVirtual(printer.ip)) return [key, { online: true }];
            // It is printing, so it is there. Asking now could get in the way of the ticket.
            if (printQueue.isBusy(printer.ip)) return [key, { ...(answers.get(key) || { online: true }), printing: true }];
            // Once more on silence: some printers drop a bare connection now and then.
            let answer = await checkPrinter(printer);
            if (!answer.online) answer = await checkPrinter(printer);
            return [key, answer];
        })));
        answers = now;
        lastStatuses = [
            ...list.map(([key, printer]) => ({ ...printer, trouble: getTrouble(key) || undefined, ...now.get(key) })),
            // Practice printers only while prints are kept.
            ...(DebugStore.isEnabled() ? virtualPrinter.getAll().map(({ ip, port, name }) => ({ id: `virtual-${ip}`, ip, port, name, online: true, virtual: true })) : []),
        ];
        onStatus(lastStatuses);
        broadcast({ type: 'STATUS', statuses: lastStatuses });
    }

    /** Every eight seconds while someone looks, else four times slower. */
    function keepLooking() {
        let round = 0;
        statusTimer = setInterval(() => {
            round += 1;
            const watched = clientSubscriptions.size > 0 || Date.now() - lastLook < 2 * STATUS_INTERVAL_MS;
            if (watched || round % 4 === 0) pollStatuses().catch(() => {});
        }, STATUS_INTERVAL_MS);
    }

    // Resolve printer IP via station routing if the job doesn't specify an IP
    // but includes a station name. Stations are configured in config.json:
    // { stations: { Kitchen: { ip: '192.168.1.50', port: 9100 }, Bar: { ip: '192.168.1.51' } } }
    function resolvePrinter(job) {
        if (job.ip) return { ip: job.ip, port: job.port || 9100 };
        const stations = getStations();
        if (!stations) return null;
        const stationName = job.payload && (job.payload.station || job.payload.stationName);
        if (!stationName) return null;
        const station = stations[stationName] || stations[String(stationName).toUpperCase()];
        if (!station) return null;
        return { ip: station.ip, port: station.port || 9100 };
    }

    // When preview capture is on and the job targets a real printer, also
    // route a copy to a virtual printer so the user can preview without
    // paper. This is transparent - the real print still goes out.
    function maybeMirrorToVirtual(job) {
        if (!DebugStore.isEnabled()) return;
        // A job already aimed at a simulator is its own preview; mirroring it
        // printed the same slip twice.
        if (job.mirror || virtualPrinter.isVirtual(job.ip)) return;
        const virtuals = virtualPrinter.getAll();
        if (virtuals.length === 0) return;
        // Find a virtual printer with matching paper width, or first available
        const match = virtuals.find(v => v.paperWidth === (job.paperWidth || 80)) || virtuals[0];
        // Clone job and route to virtual printer
        const mirrored = { ...job, ip: match.ip, port: match.port, mirror: true };
        // Don't double-capture in debug store - the virtual print is the preview
        handlePrint(mirrored).catch(() => {});
    }

    async function handlePrint(job) {
        // Printer grouping: resolve station name to IP if not specified
        const resolved = resolvePrinter(job);
        if (resolved) {
            job.ip = resolved.ip;
            job.port = resolved.port;
        }
        const { type, ip, port, payload, paperWidth, name } = job;
        const protocolIssue = validatePrintJob({
            type, printerIp: ip, printerPort: port, paperWidth, content: payload,
        });
        if (protocolIssue) throw new Error(`Rejected print job: ${protocolIssue}`);
        if (!ip) throw new Error('No printer IP resolved (no IP in job and no matching station)');
        if (!isAllowedPrinterEndpoint(ip, port)) throw new Error('Printer must be on a local subnet with a valid port');
        if (paperWidth != null && ![58, 80].includes(Number(paperWidth))) throw new Error('Unsupported paper width');
        // Execute the actual print first - capture in DebugStore only on success
        // so a failed print doesn't leave a phantom PRINTED entry.
        if (type === 'TEST') await printTest(ip, port, name || (payload && payload.printerName), paperWidth);
        else if (type === 'KOT') await printKot(ip, port, payload, paperWidth);
        else if (type === 'INVOICE') await printInvoice(ip, port, payload, paperWidth);
        else if (type === 'FOLIO_INVOICE') await printFolioInvoice(ip, port, payload, paperWidth);
        else if (type === 'GUEST_PIN') await printGuestPin(ip, port, payload, paperWidth);
        else if (type === 'EV_RECEIPT') await printEvReceipt(ip, port, payload, paperWidth);
        else throw new Error(`Unknown job type: ${type}`);
        // Capture successful print for print preview. Mirrors are skipped (the
        // real print was captured already); a print sent straight to a
        // simulator is kept, so it shows in Print history like any other.
        if (!job.mirror) {
            DebugStore.addJob({
                type, ip, port: port || 9100, paperWidth: paperWidth || 80,
                payload, status: 'PRINTED', source: job.source || 'ws',
            });
        }
    }

    wss.on('connection', (ws) => {
        log('Client connected');
        ws.send(JSON.stringify({ type: 'CONNECTED', version: VERSION, platform: process.platform }));
        if (lastStatuses.length) ws.send(JSON.stringify({ type: 'STATUS', statuses: lastStatuses }));

        ws.on('message', async (raw) => {
            if (raw.length > MAX_WS_MESSAGE_BYTES) {
                ws.close(1009, 'Message too large');
                return;
            }
            let msg;
            try { msg = JSON.parse(raw.toString()); } catch { return; }

            // Bandwidth optimization: decompress gzipped payloads
            if (msg.compressed && msg.payloadB64) {
                try {
                    const buf = Buffer.from(msg.payloadB64, 'base64');
                    msg.payload = JSON.parse(zlib.gunzipSync(buf, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString());
                    delete msg.compressed;
                    delete msg.payloadB64;
                } catch (e) {
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: 'Decompression failed' }));
                    return;
                }
            }

            if (msg.type === 'PING') { ws.send(JSON.stringify({ type: 'PONG' })); return; }

            if (msg.type === 'SUBSCRIBE') {
                subscribeClient(ws, msg.printers);
                pollStatuses().catch(() => {}); // immediate first read
                return;
            }

            if (PRINT_TYPES.has(msg.type)) {
                if (!msg.ip) {
                    const resolved = resolvePrinter(msg);
                    if (resolved) {
                        msg.ip = resolved.ip;
                        msg.port = resolved.port;
                    }
                }
                if (!msg.ip) {
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: 'No printer IP' }));
                    onPrintResult(false, 'No printer IP');
                    return;
                }
                if (!isAllowedPrinterEndpoint(msg.ip, msg.port)) {
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: 'Printer must be on a local subnet with a valid port' }));
                    onPrintResult(false, 'Invalid printer endpoint');
                    return;
                }
                const protocolIssue = validatePrintJob({
                    type: msg.type, printerIp: msg.ip, printerPort: msg.port, paperWidth: msg.paperWidth, content: msg.payload,
                });
                if (protocolIssue) {
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: `Rejected print job: ${protocolIssue}` }));
                    onPrintResult(false, protocolIssue);
                    return;
                }
                // Confirm mode: ask the WS client to confirm before printing.
                // Store the owning socket alongside the job so an abandoned prompt
                // (client disconnects/navigates without answering) can be swept on
                // 'close' - otherwise the entry leaked forever (unbounded memory).
                if (confirmMode()) {
                    const pendingForClient = [...pendingConfirmations.values()].filter((entry) => entry.ws === ws).length;
                    if (pendingForClient >= MAX_CONFIRMATIONS_PER_CLIENT || typeof msg.jobId !== 'string' || !msg.jobId || pendingConfirmations.has(msg.jobId)) {
                        ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: 'Print confirmation is not available right now' }));
                        return;
                    }
                    const timeout = setTimeout(() => pendingConfirmations.delete(msg.jobId), CONFIRMATION_TIMEOUT_MS);
                    pendingConfirmations.set(msg.jobId, { ws, msg, timeout });
                    ws.send(JSON.stringify({ type: 'CONFIRM', jobId: msg.jobId, jobType: msg.type, ip: msg.ip, message: `Print ${msg.type} to ${msg.ip}?` }));
                    return;
                }
                try {
                    await printQueue.enqueue(msg.ip, () => handlePrint(msg), msg);
                    log(`Printed ${msg.type} -> ${msg.ip}:${msg.port || 9100}`);
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'PRINTED', jobType: msg.type }));
                    onPrintResult(true);
                    // Mirror to virtual printer for debug preview (transparent)
                    maybeMirrorToVirtual(msg);
                } catch (err) {
                    log(`Print FAILED ${msg.type} -> ${msg.ip}: ${err && err.message}`);
                    DebugStore.addJob({
                        type: msg.type, ip: msg.ip, port: msg.port || 9100,
                        paperWidth: msg.paperWidth || 80, payload: msg.payload,
                        status: 'FAILED', error: (err && err.message) || 'Print failed', source: 'ws',
                    });
                    onPrintResult(false, (err && err.message) || 'Print failed');
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: (err && err.message) || 'Print failed' }));
                }
                return;
            }
            if (msg.type === 'CONFIRM_RES') {
                // Client confirmed or cancelled a pending print job.
                const entry = pendingConfirmations.get(msg.jobId);
                if (!entry || entry.ws !== ws) return;
                pendingConfirmations.delete(msg.jobId);
                clearTimeout(entry.timeout);
                const pending = entry.msg;
                if (msg.confirmed === false) {
                    log(`Print ${msg.jobId} cancelled by client`);
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'CANCELLED' }));
                    return;
                }
                // Execute the confirmed job
                try {
                    await printQueue.enqueue(pending.ip, () => handlePrint(pending), pending);
                    log(`Printed (confirmed) ${pending.type} -> ${pending.ip}:${pending.port || 9100}`);
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'PRINTED', jobType: pending.type }));
                    onPrintResult(true);
                    maybeMirrorToVirtual(pending);
                } catch (err) {
                    log(`Print FAILED (confirmed) ${pending.type} -> ${pending.ip}: ${err && err.message}`);
                    DebugStore.addJob({
                        type: pending.type, ip: pending.ip, port: pending.port || 9100,
                        paperWidth: pending.paperWidth || 80, payload: pending.payload,
                        status: 'FAILED', error: (err && err.message) || 'Print failed', source: 'ws',
                    });
                    onPrintResult(false, (err && err.message) || 'Print failed');
                    ws.send(JSON.stringify({ type: 'RESULT', jobId: msg.jobId, status: 'FAILED', error: (err && err.message) || 'Print failed' }));
                }
                return;
            }
        });

        ws.on('close', () => {
            unsubscribeClient(ws);
            // Sweep any print confirmations this socket never answered so the map
            // can't grow without bound across a long desk shift.
            for (const [jobId, entry] of pendingConfirmations) {
                if (entry.ws === ws) {
                    clearTimeout(entry.timeout);
                    pendingConfirmations.delete(jobId);
                }
            }
            log('Client disconnected');
        });
        ws.on('error', () => {});
    });

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            keepLooking();
            log(`Listening on http://localhost:${port} (HTTP + WebSocket)`);
            resolve({
                getState: () => ({ version: VERSION, port, statuses: lastStatuses }),
                close: () => new Promise((resolveClose) => {
                    if (statusTimer) { clearInterval(statusTimer); statusTimer = null; }
                    for (const entry of pendingConfirmations.values()) clearTimeout(entry.timeout);
                    pendingConfirmations.clear();
                    for (const client of wss.clients) {
                        try { client.terminate(); } catch { /* ignore */ }
                    }
                    try { wss.close(); } catch { /* ignore */ }
                    let done = false;
                    const finish = () => { if (done) return; done = true; resolveClose(); };
                    const fallback = setTimeout(finish, 1500);
                    fallback.unref && fallback.unref();
                    try {
                        server.close(() => { clearTimeout(fallback); finish(); });
                        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
                    } catch {
                        clearTimeout(fallback);
                        finish();
                    }
                }),
            });
        });
    });
}

module.exports = { startServer, buildAllowedHosts, registrableParent, isOriginHostAllowed };
