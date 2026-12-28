'use strict';

// Network printer discovery.
//
// Primary:   mDNS / Bonjour (passive - no port scanning, no IDS triggers).
// Secondary: IP port scan (only on explicit "Deep Scan" request, low
//            concurrency to avoid tripping enterprise IDS / managed switches).

const net = require('net');
const os = require('os');
const dns = require('dns');

const PRINTER_PORTS = [
    { port: 9100, type: 'RAW' },
    { port: 631, type: 'IPP' },
    { port: 515, type: 'LPD' },
];

// ── mDNS / Bonjour discovery (passive) ──────────────────────────────────────
// Uses bonjour-service if available; falls back to port scan if not installed.
let Bonjour = null;
try { Bonjour = require('bonjour-service'); } catch { /* optional dep */ }

const MDNS_SERVICE_TYPES = [
    { type: 'printer', defaultPort: 515, defaultPortType: 'LPD' },
    { type: 'pdl-datastream', defaultPort: 9100, defaultPortType: 'RAW' },
    { type: 'ipp', defaultPort: 631, defaultPortType: 'IPP' },
];

async function discoverViaMdns() {
    if (!Bonjour) return [];
    return new Promise((resolve) => {
        const bonjour = new Bonjour.Bonjour();
        const foundByKey = new Map();
        const timer = setTimeout(() => {
            try { bonjour.destroy(); } catch { /* ignore */ }
            resolve([...foundByKey.values()]);
        }, 3000); // 3s passive listen window
        timer.unref && timer.unref();

        for (const svcType of MDNS_SERVICE_TYPES) {
            bonjour.find({ type: svcType.type }, (service) => {
                if (!service || !service.addresses || !service.addresses.length) return;
                const ip = service.addresses.find((a) => !a.includes(':')) || service.addresses[0];
                if (!ip) return;
                const port = service.port || svcType.defaultPort;
                const key = `${ip}:${port}`;
                if (foundByKey.has(key)) return;
                const portType = svcType.type === 'ipp' || (service.txt && service.txt.pdl)
                    ? 'IPP'
                    : (port === 9100 ? 'RAW' : svcType.defaultPortType);
                foundByKey.set(key, {
                    ip, port, portType,
                    hostname: service.name || service.host || null,
                    identified: true,
                    source: 'mdns',
                });
            });
        }
    });
}

// ── IPv4 CIDR / subnet helpers ──────────────────────────────────────────────

const VIRTUAL_IFACE_PATTERN = /(^|\b)(lo|loopback|docker|veth|br-|virbr|vmnet|vboxnet|utun|tun\d|tap\d|tailscale|wg\d|wsl|vethernet|hyper-v|vmware|virtualbox)/i;

function isVirtualInterfaceName(name) {
    return VIRTUAL_IFACE_PATTERN.test(String(name || ''));
}

function ipv4ToInt(ip) {
    const parts = String(ip || '').split('.');
    if (parts.length !== 4) return null;
    let out = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

function prefixToMask(prefix) {
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    if (prefix === 0) return 0;
    return (0xffffffff << (32 - prefix)) >>> 0;
}

function parseCidr(cidr) {
    const raw = String(cidr || '').trim();
    const slash = raw.indexOf('/');
    if (slash === -1) return null;
    const ipInt = ipv4ToInt(raw.slice(0, slash));
    const prefix = Number(raw.slice(slash + 1));
    const maskInt = prefixToMask(prefix);
    if (ipInt === null || maskInt === null) return null;
    return { network: (ipInt & maskInt) >>> 0, mask: maskInt, prefix };
}

function ipInCidr(ip, cidr) {
    const ipInt = ipv4ToInt(ip);
    const parsed = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
    if (ipInt === null || !parsed) return false;
    return ((ipInt & parsed.mask) >>> 0) === parsed.network;
}

function localCidrs({ excludeVirtual = false } = {}) {
    const cidrs = [];
    const seen = new Set();
    const interfaces = os.networkInterfaces();
    for (const [name, iface] of Object.entries(interfaces)) {
        if (!iface) continue;
        if (excludeVirtual && isVirtualInterfaceName(name)) continue;
        for (const addr of iface) {
            const fam = typeof addr.family === 'string' ? addr.family : (addr.family === 4 ? 'IPv4' : 'IPv6');
            if (fam === 'IPv4' && !addr.internal) {
                const ipInt = ipv4ToInt(addr.address);
                const maskInt = ipv4ToInt(addr.netmask);
                if (ipInt === null || maskInt === null) continue;
                const network = (ipInt & maskInt) >>> 0;
                const key = `${network}/${maskInt}`;
                if (!seen.has(key)) {
                    seen.add(key);
                    cidrs.push({ network, mask: maskInt, address: addr.address, netmask: addr.netmask });
                }
            }
        }
    }
    return cidrs;
}

function allowedExtraCidrs() {
    const raw = String(process.env.NIVAS_ALLOWED_PRINTER_CIDRS || '');
    const out = [];
    for (const entry of raw.split(',')) {
        const parsed = parseCidr(entry);
        if (parsed) out.push(parsed);
    }
    return out;
}

// ── IP port scan (active - only on explicit request) ────────────────────────

function localSubnets({ excludeVirtual = true } = {}) {
    const bases = new Set();
    const interfaces = os.networkInterfaces();
    for (const [name, iface] of Object.entries(interfaces)) {
        if (!iface) continue;
        if (excludeVirtual && isVirtualInterfaceName(name)) continue;
        for (const addr of iface) {
            const fam = typeof addr.family === 'string' ? addr.family : (addr.family === 4 ? 'IPv4' : 'IPv6');
            if (fam === 'IPv4' && !addr.internal) {
                const parts = addr.address.split('.');
                if (parts.length === 4) bases.add(`${parts[0]}.${parts[1]}.${parts[2]}`);
            }
        }
    }
    return [...bases];
}

function isLocalSubnetIp(ip) {
    const ipInt = ipv4ToInt(ip);
    if (ipInt === null) return false;
    for (const cidr of localCidrs({ excludeVirtual: false })) {
        if (((ipInt & cidr.mask) >>> 0) === cidr.network) return true;
    }
    for (const cidr of allowedExtraCidrs()) {
        if (((ipInt & cidr.mask) >>> 0) === cidr.network) return true;
    }
    return false;
}

function probePort(ip, port, timeoutMs) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const done = (result) => { if (settled) return; settled = true; socket.destroy(); resolve(result); };
        socket.setTimeout(timeoutMs || 900);
        // NOTE: some thermal-printer firmware and Windows-shared print servers
        // RESET a bare port probe (RST after accept) - `error` fires here and we
        // report offline - yet still accept a real ESC/POS print (which sends
        // data immediately after connect). The status loop in server.js retries
        // once before broadcasting offline to absorb this; the test-print path
        // skips the probe entirely (render.js flush → thermal-printer.execute).
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
        socket.connect(port, ip);
    });
}

function reverseHostname(ip) {
    return new Promise((resolve) => {
        try { dns.reverse(ip, (err, names) => resolve(err || !names ? null : names[0] || null)); }
        catch { resolve(null); }
    });
}

/**
 * Active IP scan - low concurrency (10) to avoid triggering IDS.
 * Only call this on explicit user action ("Deep Scan" button).
 * `deadlineMs` caps total wall-clock time so a /24 with no printers can't hang
 * the caller for ~70s; whatever was found by the deadline is returned.
 */
async function discoverViaScan(deadlineMs = 0) {
    const bases = localSubnets();
    if (!bases.length) return [];
    const found = [];
    const CONCURRENCY = 10; // low - avoid IDS triggers on managed networks
    const deadline = deadlineMs > 0 ? Date.now() + deadlineMs : Infinity;

    for (const base of bases) {
        if (Date.now() >= deadline) break;
        const hosts = Array.from({ length: 254 }, (_, i) => i + 1);
        for (let start = 0; start < hosts.length; start += CONCURRENCY) {
            if (Date.now() >= deadline) break;
            const batch = hosts.slice(start, start + CONCURRENCY);
            await Promise.all(batch.map(async (octet) => {
                const ip = `${base}.${octet}`;
                for (const { port, type } of PRINTER_PORTS) {
                    if (await probePort(ip, port)) {
                        const hostname = await reverseHostname(ip);
                        found.push({ ip, port, portType: type, hostname, identified: true, source: 'scan' });
                        break;
                    }
                }
            }));
        }
    }

    found.sort((a, b) => {
        const an = a.ip.split('.').map(Number);
        const bn = b.ip.split('.').map(Number);
        for (let i = 0; i < 4; i++) if (an[i] !== bn[i]) return an[i] - bn[i];
        return 0;
    });
    return found;
}

/**
 * Discover printers. Tries mDNS (passive) first, then falls back to
 * IP scan only if deepScan=true (user explicitly clicked "Deep Scan").
 */
async function discoverPrinters({ deepScan = false, deadlineMs = 0 } = {}) {
    // Always try mDNS first - fast, passive, no IDS risk.
    const mdnsResults = await discoverViaMdns();
    if (mdnsResults.length > 0 && !deepScan) return mdnsResults;

    // If mDNS found nothing OR user requested deep scan, also run IP scan (bounded).
    if (deepScan || mdnsResults.length === 0) {
        const scanResults = await discoverViaScan(deadlineMs);
        // Merge: dedup by IP, prefer mDNS entries (they have better metadata).
        const seen = new Set(mdnsResults.map((p) => p.ip));
        const merged = [...mdnsResults, ...scanResults.filter((p) => !seen.has(p.ip))];
        return merged;
    }

    return mdnsResults;
}

/**
 * The printers that can take tickets and bills: whatever listens on port 9100 in the networks of this
 * computer. Office printers announce themselves, ticket printers mostly do not, so every address is tried.
 */
async function findTicketPrinters({ bases = localSubnets(), probe = probePort, nameOf = reverseHostname, announced = discoverViaMdns } = {}) {
    const hosts = bases.flatMap((base) => Array.from({ length: 254 }, (_, i) => `${base}.${i + 1}`));
    const names = announced().catch(() => []);
    const found = [];
    const next = async () => {
        for (let ip = hosts.shift(); ip; ip = hosts.shift()) if (await probe(ip, 9100)) found.push(ip);
    };
    await Promise.all(Array.from({ length: 24 }, next));
    const known = new Map((await names).map(({ ip, hostname }) => [ip, hostname]));
    return Promise.all(found.sort((a, b) => ipv4ToInt(a) - ipv4ToInt(b)).slice(0, 64)
        .map(async (ip) => ({ ip, port: 9100, hostname: (known.get(ip) || await nameOf(ip) || '').slice(0, 100) || null })));
}

// Quick reachability probe used for online/offline status broadcasting.
// Default timeout 3000ms: slow-to-handshake printers (busy, congested Wi-Fi,
// print-server spoolers) routinely exceeded the old 1500ms probe yet still
// accepted the 7000ms test-print path - manifesting as "status always offline
// even though the test page prints". 3000ms is well under the 8s status poll
// interval and still fails fast on truly offline stations.

module.exports = {
    discoverPrinters,
    findTicketPrinters,
    discoverViaScan,
    localSubnets,
    localCidrs,
    isLocalSubnetIp,
    ipInCidr,
    parseCidr,
    isVirtualInterfaceName,
};
