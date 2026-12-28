'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { READY, NO_PAPER, fakePrinter, fakeAccount, settle, until, getConfig } = require('./stand-in');
const { startServer } = require('../src/server');
const { startPoller } = require('../src/poller');
const { sendTicket, checkPrinter } = require('../src/printer-link');
const { DebugStore } = require('../src/debug-store');

const TOKEN = 'k'.repeat(64);
async function bridge(t, options) {
    const port = await new Promise((resolve) => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); }); });
    const server = await startServer({ port, localToken: TOKEN, ...options });
    t.after(() => server.close());
    return (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, {
        ...(body && { method: 'POST', body: JSON.stringify(body) }), headers: { 'x-bridge-token': TOKEN, 'x-debug-token': TOKEN, ...headers },
    });
}

test('a printer that can say so tells that its paper ran out, and one that is off is not answering', async (t) => {
    let answers = READY;
    const printer = await fakePrinter({ status: () => answers });
    // Only a printer that has answered while printing is questioned.
    assert.deepEqual(await checkPrinter(printer.address), { online: true });
    await sendTicket(printer.address, Buffer.from('two teas\n'), 10);
    answers = NO_PAPER;
    assert.match((await checkPrinter(printer.address)).trouble, /out of paper/);
    answers = READY;
    assert.equal((await checkPrinter(printer.address)).trouble, '');
    printer.close();
    await settle();
    assert.deepEqual(await checkPrinter(printer.address), { online: false });
});

test('the page shows the printers of the hotel, and only those print a test page', async (t) => {
    const printer = await fakePrinter();
    t.after(printer.close);
    const call = await bridge(t, { getQueueStatus: () => ({ configured: true, connected: true }), getPrinters: () => [{ name: 'Kitchen', paperWidth: 80, ...printer.address }] });
    const html = await (await call('/status', null, { accept: 'text/html' })).text();
    assert.match(html, /<strong>Kitchen<\/strong>/);
    assert.match(html, /Printing works/);
    assert.equal((await call('/printers/test', printer.address)).status, 200);
    await until(() => /Kitchen/.test(printer.paper), 'the test page is on paper');
    assert.equal((await call('/printers/test', { ip: '127.0.0.9', port: 9100 })).status, 404);
    assert.equal((await call('/printers/test', printer.address, { 'x-bridge-token': 'wrong' })).status, 403);
});

test('a bill is not printed again from here, where its copy would have no number', async (t) => {
    const printer = await fakePrinter();
    t.after(printer.close);
    const call = await bridge(t, {});
    DebugStore.setEnabled(true);
    t.after(() => { DebugStore.setEnabled(false); DebugStore.clearAll(); });
    const kept = (type) => DebugStore.addJob({ type, ...printer.address, payload: { items: [{ name: 'Momo', qty: 1 }] } });
    const bill = await call(`/debug/reprint/${kept('INVOICE')}`, {});
    assert.equal(bill.status, 409);
    assert.match((await bill.json()).error, /from Nivas/);
    assert.equal((await call(`/debug/reprint/${kept('KOT')}`, {})).status, 200);
    await until(() => /Momo/.test(printer.paper), 'the kitchen ticket is on paper');
    assert.match(printer.paper, /PRINTED AGAIN/);
});

test('Nivas says which hotel this is and what printers it has; a refused key is told apart from no internet', async (t) => {
    fakeAccount(t, [], {});
    const answered = global.fetch;
    let answer = (url, options) => (url.endsWith('/ping') ? Response.json({ data: { ok: true, hotelName: 'Hotel Himalaya', printers: [{ name: 'Kitchen', ip: '10.0.0.5', port: 9100 }] } }) : answered(url, options));
    global.fetch = async (...args) => answer(...args);
    const seen = [];
    const poller = startPoller({ getConfig, onStatus: (status) => seen.push(status) });
    await until(() => poller.about().printers, 'the printers are known');
    assert.equal(poller.about().hotelName, 'Hotel Himalaya');
    answer = () => new Response(null, { status: 401 });
    await until(() => seen.at(-1).problem === 'refused', 'the key is refused');
    answer = () => { throw new TypeError('fetch failed'); };
    await until(() => seen.at(-1).problem === 'offline', 'there is no internet');
    poller.stop();
});
