'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const { loadDedup, writeDedup } = require('../src/poller');
const { renderJobToHtml, VirtualPrinter } = require('../src/debug-render');
const { ipInCidr, isLocalSubnetIp, isVirtualInterfaceName } = require('../src/discovery');
const { buildAllowedHosts, isOriginHostAllowed, registrableParent, startServer } = require('../src/server');
const { PRIORITY, getPriority } = require('../src/queue');
const { buildInvoice, buildEvReceipt, asciiSafe } = require('../src/render');
const virtualPrinter = require('../src/virtual-printer');

async function getFreePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close((error) => error ? reject(error) : resolve(port));
        });
    });
}

test('poller dedup persists to disk and reloads cleanly (DEDUP_FILE fix)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nivas-dedup-'));
    const prev = process.env.NIVAS_DEBUG_DIR;
    process.env.NIVAS_DEBUG_DIR = tmpDir;
    try {
        const map = new Map([
            ['job-101', Date.now()],
            ['job-stale', Date.now() - 48 * 60 * 60 * 1000],
        ]);
        writeDedup(map);
        const dedupFile = path.join(tmpDir, 'dedup.json');
        assert.equal(fs.existsSync(dedupFile), true);
        const reloaded = loadDedup();
        assert.equal(reloaded.has('job-101'), true);
        assert.equal(reloaded.has('job-stale'), false);
    } finally {
        if (prev === undefined) delete process.env.NIVAS_DEBUG_DIR;
        else process.env.NIVAS_DEBUG_DIR = prev;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('debug HTML renderer supports EV_RECEIPT with lakh formatting and room wording', async () => {
    const html = await renderJobToHtml({
        type: 'EV_RECEIPT',
        paperWidth: 80,
        ip: '127.0.0.101',
        port: 9100,
        payload: {
            hotelName: 'Hotel Himalaya',
            invoiceNumber: 'EV-2026-09',
            currency: 'NPR',
            vehicleNumber: 'BA 2 PA 9999',
            roomNumber: '204',
            isBilledToRoom: true,
            exVat: 100000,
            vat: 13000,
            vatRate: 0.13,
            grandTotal: 113000,
        },
    });
    assert.doesNotMatch(html, /Unknown job type/);
    assert.match(html, /EV CHARGING RECEIPT/);
    assert.match(html, /NPR 1,13,000\.00/);
    assert.match(html, /Charged to Room 204 bill/);
});

test('CIDR matching handles non-/24 subnets, NIVAS_ALLOWED_PRINTER_CIDRS, and virtual NIC filtering', () => {
    assert.equal(ipInCidr('10.20.3.45', '10.20.0.0/22'), true);
    assert.equal(ipInCidr('10.20.4.1', '10.20.0.0/22'), false);
    assert.equal(ipInCidr('172.16.80.12', '172.16.0.0/16'), true);
    assert.equal(ipInCidr('8.8.8.8', '192.168.1.0/24'), false);

    const prev = process.env.NIVAS_ALLOWED_PRINTER_CIDRS;
    process.env.NIVAS_ALLOWED_PRINTER_CIDRS = '10.99.0.0/22';
    try {
        assert.equal(isLocalSubnetIp('10.99.2.15'), true);
        assert.equal(isLocalSubnetIp('198.51.100.10'), false);
    } finally {
        if (prev === undefined) delete process.env.NIVAS_ALLOWED_PRINTER_CIDRS;
        else process.env.NIVAS_ALLOWED_PRINTER_CIDRS = prev;
    }

    assert.equal(isVirtualInterfaceName('vEthernet (WSL)'), true);
    assert.equal(isVirtualInterfaceName('docker0'), true);
    assert.equal(isVirtualInterfaceName('utun3'), true);
    assert.equal(isVirtualInterfaceName('Ethernet'), false);
    assert.equal(isVirtualInterfaceName('en0'), false);
});

test('origin allowlist allows registrable parent siblings while blocking shared PaaS parents', () => {
    assert.equal(registrableParent('api.hotel.com.np'), 'hotel.com.np');
    assert.equal(registrableParent('api.resort.example'), 'resort.example');

    const hosts = buildAllowedHosts('https://api.hotel.com.np');
    assert.equal(isOriginHostAllowed('app.hotel.com.np', hosts), true);
    assert.equal(isOriginHostAllowed('hotel.com.np', hosts), true);
    assert.equal(isOriginHostAllowed('evil.com.np', hosts), false);

    const paasHosts = buildAllowedHosts('https://my-hotel.vercel.app');
    assert.equal(isOriginHostAllowed('my-hotel.vercel.app', paasHosts), true);
    assert.equal(isOriginHostAllowed('other-tenant.vercel.app', paasHosts), false);
});

test('queue prioritizes EV_RECEIPT alongside invoices ahead of tests', () => {
    assert.equal(PRIORITY.EV_RECEIPT, 1);
    assert.equal(getPriority({ type: 'EV_RECEIPT' }), 1);
    assert.ok(getPriority({ type: 'KOT' }) < getPriority({ type: 'EV_RECEIPT' }));
    assert.ok(getPriority({ type: 'EV_RECEIPT' }) < getPriority({ type: 'TEST' }));
});

test('58mm invoice uses cellSize 4 for QR, defaults missing qty to 1, and normalizes Unicode punctuation', () => {
    const vp = new VirtualPrinter(58);
    buildInvoice(vp, {
        hotelName: 'Hotel — “Summit”',
        invoiceNumber: 'INV-58',
        currency: 'NPR',
        items: [{ name: 'Momo × 1', price: 250 }],
        subtotal: 250,
        grandTotal: 250,
        qr: { qrMessage: 'FONEPAY-DATA', amount: 250 },
    }, 58);
    const qrLine = vp.lines.find((l) => l.type === 'qr');
    assert.ok(qrLine);
    assert.equal(qrLine.cellSize, 4);
    const html = vp.toHtml();
    assert.doesNotMatch(html, /undefined/);
    assert.equal(asciiSafe('Tea — ₹50…'), 'Tea - Rs.50...');
});

test('virtual printer reuses freed synthetic IPs and debug toggle accepts explicit boolean', async () => {
    const a = virtualPrinter.add('reuse-a-' + Math.random().toString(36).slice(2), 80);
    const b = virtualPrinter.add('reuse-b-' + Math.random().toString(36).slice(2), 80);
    assert.ok(a && b);
    const freedIp = a.ip;
    virtualPrinter.remove(freedIp);
    const c = virtualPrinter.add('reuse-c-' + Math.random().toString(36).slice(2), 80);
    assert.equal(c.ip, freedIp);
    virtualPrinter.remove(b.ip);
    virtualPrinter.remove(c.ip);

    const port = await getFreePort();
    const token = 'b'.repeat(64);
    let toggleCalls = 0;
    const bridge = await startServer({ port, localToken: token, onDebugToggle: () => { toggleCalls += 1; } });
    try {
        const resOn = await fetch(`http://127.0.0.1:${port}/debug/toggle`, {
            method: 'POST',
            headers: { 'x-debug-token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: true }),
        });
        assert.equal(resOn.status, 200);
        assert.equal((await resOn.json()).enabled, true);

        const resOff = await fetch(`http://127.0.0.1:${port}/debug/toggle`, {
            method: 'POST',
            headers: { 'x-debug-token': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: false }),
        });
        assert.equal(resOff.status, 200);
        assert.equal((await resOff.json()).enabled, false);
        assert.equal(toggleCalls, 2);
    } finally {
        await bridge.close();
    }
});
