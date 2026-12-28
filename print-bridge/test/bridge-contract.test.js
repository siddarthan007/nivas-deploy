'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeApiUrl, normalizeConfig, readForm } = require('../src/config');
const { validatePrintJob } = require('../src/protocol');
const { renderJobToHtml } = require('../src/debug-render');
const { startServer } = require('../src/server');
const net = require('node:net');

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

test('configuration accepts only a credential-free HTTP(S) Nivas address', () => {
    assert.equal(normalizeApiUrl('https://app.nivas.example/'), 'https://app.nivas.example');
    assert.throws(() => normalizeApiUrl('file:///tmp/config'), /http or https/);
    assert.throws(() => normalizeApiUrl('https://key@hotel.example'), /embedded credentials/);
    const config = normalizeConfig({ apiUrl: 'https://hotel.example', printKey: '' }, { printKey: 'pbk_0123456789abcdef' });
    assert.equal(config.printKey, 'pbk_0123456789abcdef');
});

test('print protocol rejects control codes and accepts supported local-print job shapes', () => {
    assert.equal(validatePrintJob({
        type: 'EV_RECEIPT', printerIp: '192.168.1.20', printerPort: 9100, paperWidth: 80,
        content: { hotelName: 'Nivas Lodge', items: [{ name: 'Charging', quantity: 1 }] },
    }), null);
    assert.match(validatePrintJob({
        type: 'KOT', printerIp: '192.168.1.20', paperWidth: 80, content: { note: 'ok\u001b@' },
    }) || '', /control characters/);
    assert.match(validatePrintJob({ type: 'RAW', printerIp: '192.168.1.20', content: {} }) || '', /unsupported/);
});

test('HTML debug preview escapes receipt content rather than rendering it', async () => {
    const html = await renderJobToHtml({
        type: 'INVOICE', paperWidth: 80, ip: '127.0.0.1', port: 9100,
        payload: { hotelName: '<script>window.pwned=1</script>', items: [], subtotal: 0, grandTotal: 0 },
    });
    assert.match(html, /&lt;script&gt;window\.pwned=1&lt;\/script&gt;/);
    assert.doesNotMatch(html, /<script>window\.pwned=1<\/script>/);
});

test('private local preview routes require the bridge token', async () => {
    const port = await getFreePort();
    const token = 'a'.repeat(64);
    const bridge = await startServer({ port, localToken: token });
    try {
        const denied = await fetch(`http://127.0.0.1:${port}/virtual`);
        assert.equal(denied.status, 403);
        const allowed = await fetch(`http://127.0.0.1:${port}/virtual`, { headers: { 'x-bridge-token': token } });
        assert.equal(allowed.status, 200);
    } finally {
        bridge.close();
    }
});

test('saved keys stay paired with their original address', () => {
    const existing = { apiUrl: 'https://one.example', printKey: 'pbk_0123456789abcdef' };
    assert.throws(() => normalizeConfig({ apiUrl: 'https://two.example' }, existing), /Paste the connection code/);
    assert.equal(normalizeConfig({ apiUrl: 'https://one.example/' }, existing).printKey, existing.printKey);
    assert.throws(() => normalizeApiUrl('https://one.example?other=1'), /query/);
});

test('one connection code holds the address and the key; a key alone needs the address', () => {
    assert.deepEqual(readForm({ code: ' https://app.nivas.example#pbk_0123456789abcdef ' }), { apiUrl: 'https://app.nivas.example', printKey: 'pbk_0123456789abcdef' });
    assert.deepEqual(readForm({ code: 'pbk_0123456789abcdef', address: 'app.nivas.example/hotel/settings/printers?tab=1' }), { apiUrl: 'https://app.nivas.example', printKey: 'pbk_0123456789abcdef' });
    assert.equal(readForm({ code: '', address: 'app.localhost' }).apiUrl, 'http://app.localhost');
    assert.throws(() => normalizeConfig(readForm({ code: 'https://app.nivas.example#short' })), /not a connection code/);
});

test('a proxy page with HTTP 200 cannot look like a healthy bridge', () => {
    const { checkPing, readQueue } = require('../src/config');
    assert.equal(checkPing(null).ok, false);
    assert.equal(checkPing({ data: { ok: true, hotelName: 'Test' } }).hotelName, 'Test');
    assert.throws(() => readQueue({ data: {} }), /queue response/);
    assert.deepEqual(readQueue({ data: { jobs: [] } }), []);
});

test('HTTP pairing is limited to the two portless Docker hosts', () => {
    assert.equal(normalizeApiUrl('http://localhost/'), 'http://localhost');
    assert.equal(normalizeApiUrl('http://app.localhost'), 'http://app.localhost');
    for (const host of ['localhost:80', 'app.localhost:8000', '127.0.0.1', '[::1]',
        'app.localhost.example', 'guest.localhost', 'host.localhost.', 'localhost@other.example']) {
        assert.throws(() => normalizeApiUrl('http://' + host));
    }
    assert.equal(normalizeApiUrl('https://hotel.example:8443'), 'https://hotel.example:8443');
});
