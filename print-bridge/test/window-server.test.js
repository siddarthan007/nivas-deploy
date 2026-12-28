'use strict';
require('./stand-in');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startServer } = require('../src/server');
const { DebugStore } = require('../src/debug-store');

const TOKEN = 'window-token-0123456789';
let port = 9410;
async function bridge(t, options = {}) {
    const handle = await startServer({ port: ++port, localToken: TOKEN, log: () => {}, ...options });
    t.after(() => handle.close());
    const at = port;
    return (path, { token, host = `127.0.0.1:${at}`, body, headers } = {}) => new Promise((resolve, reject) => {
        const req = http.request({ port: at, host: '127.0.0.1', path, method: body ? 'POST' : 'GET', headers: { host, ...(token && { 'x-bridge-token': token }), ...(body && { 'content-type': 'application/json' }), ...headers } }, (res) => {
            let text = '';
            res.on('data', (part) => { text += part; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
    });
}

test('a website that points its own name at this computer reads nothing', async (t) => {
    const ask = await bridge(t);
    for (const host of ['evil.example', `evil.example:${port}`, `127.0.0.1.evil.example:${port}`]) assert.equal((await ask('/status', { host })).status, 421, host);
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) assert.equal((await ask('/status', { host })).status, 200, host);
});

test('the pages run only their own files and stand in no frame', async (t) => {
    const ask = await bridge(t, { getSettings: () => ({ computerName: 'Front desk' }) });
    for (const path of ['/status', '/settings']) {
        const { status, headers, text } = await ask(path, { token: TOKEN, headers: { accept: 'text/html' } });
        assert.equal(status, 200);
        assert.match(headers['content-security-policy'], /script-src 'self'.*frame-ancestors 'none'/);
        assert.doesNotMatch(text, /<script>|<style|style="| on[a-z]+="/);
    }
});

test('only the windows of Print Bridge read and change its settings', async (t) => {
    const changes = [], opened = [];
    const ask = await bridge(t, {
        getSettings: () => ({ computerName: '<Front desk>', startsWithComputer: true, host: 'app.hotel.example' }),
        onSettings: (change) => { changes.push(change); return { computerName: 'Bar', startsWithComputer: false }; },
        onOpen: (what) => opened.push(what),
    });
    const trusted = { origin: 'https://app.nivaspms.com' };
    assert.equal((await ask('/settings', { headers: trusted })).status, 403);
    assert.equal((await ask('/settings', { headers: trusted, body: { startWithComputer: false } })).status, 403);
    assert.equal((await ask('/open', { headers: trusted, body: { what: 'log' } })).status, 403);
    assert.equal((await ask('/settings', { token: 'wrong', body: { startWithComputer: false } })).status, 403);
    assert.deepEqual([changes, opened], [[], []]);

    const page = await ask('/settings', { token: TOKEN });
    assert.match(page.text, /value="&lt;Front desk&gt;"/);
    assert.match(page.text, /id="autostart" checked/);
    assert.equal((await ask('/settings', { token: TOKEN, body: { computerName: '   ' } })).status, 400);
    assert.equal((await ask('/settings', { token: TOKEN, body: { startWithComputer: 'yes' } })).status, 400);
    assert.deepEqual(JSON.parse((await ask('/settings', { token: TOKEN, body: { computerName: 'Bar' } })).text), { computerName: 'Bar', startsWithComputer: false });
    assert.equal(changes.length, 1);
    assert.equal((await ask('/open', { token: TOKEN, body: { what: 'log' } })).status, 200);
    assert.equal((await ask('/open', { token: TOKEN, body: { what: 'https://evil.example' } })).status, 400);
    assert.deepEqual(opened, ['log']);
});

test('the PIN of a guest is never kept with the copies of what was printed', () => {
    DebugStore.setEnabled(true);
    DebugStore.addJob({ id: 'pin', type: 'GUEST_PIN', printerIp: '10.0.0.5', printerPort: 9100, paperWidth: 80, payload: { roomNumber: '101', pin: '471199' } });
    const kept = JSON.stringify(DebugStore.getAllJobs());
    assert.match(kept, /101/);
    assert.doesNotMatch(kept, /471199/);
    DebugStore.setEnabled(false);
});
