'use strict';
const { fakePrinter, until, job, getConfig, settle } = require('./stand-in');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startPoller } = require('../src/poller');
const { findTicketPrinters } = require('../src/discovery');
const { openComputer } = require('../src/this-computer');
const { createNotice } = require('../src/trouble-notice');

const DESK = { id: 'desk-0001', name: 'Front desk', version: '2.11.0' };

/** An account that also takes reports. `answer` can refuse them, like a Nivas from before 2.11. */
function account(t, { batches = [], search = () => false, printers = [], answer = () => Response.json({}) } = {}) {
    const seen = { polls: [], reports: [] };
    const realFetch = global.fetch;
    t.after(() => { global.fetch = realFetch; });
    global.fetch = async (url, options) => {
        if (url.endsWith('/poll')) { seen.polls.push(options.headers); return Response.json({ data: { jobs: batches.shift() || [], search: search() } }); }
        if (url.endsWith('/heartbeat')) { const body = JSON.parse(options.body); if (body.computer) seen.reports.push(body.computer); return answer(); }
        if (url.endsWith('/ping')) return Response.json({ data: { ok: true, hotelName: 'Hotel Himalaya', printers } });
        return Response.json({ data: null });
    };
    return seen;
}

test('Nivas hears which computer this is and which printers it reaches, at once when that changes', async (t) => {
    const kitchen = { ip: '10.0.0.5', port: 9100, online: true, name: 'Kitchen' };
    let printers = [kitchen];
    const seen = account(t, { printers: [kitchen] });
    const poller = startPoller({ getConfig, getComputer: () => DESK, getPrinters: () => printers });
    t.after(() => poller.stop());
    await until(() => seen.reports.length === 1, 'the first report');
    assert.deepEqual(seen.reports[0], { ...DESK, printers: [{ ip: '10.0.0.5', port: 9100, online: true }] });
    assert.equal(seen.polls[0]['x-print-computer'], 'desk-0001');
    const polls = seen.polls.length;
    await until(() => seen.polls.length > polls + 1, 'two more polls');
    assert.equal(seen.reports.length, 1, 'nothing changed, so nothing is said again');
    printers = [{ ...kitchen, trouble: 'It is out of paper. Put in a new roll.' }];
    await until(() => seen.reports.length === 2, 'the change');
    assert.match(seen.reports[1].printers[0].trouble, /out of paper/);
});

test('a Nivas that does not know reports is left alone, and printing goes on', async (t) => {
    const printer = await fakePrinter();
    t.after(() => printer.close());
    let online = true;
    const seen = account(t, { batches: [[], [], [], [job('Momo', printer)]], answer: () => new Response('{}', { status: 422 }) });
    const poller = startPoller({ getConfig, getComputer: () => DESK, getPrinters: () => [{ ...printer.address, online: (online = !online) }] });
    t.after(() => poller.stop());
    await until(() => /Momo/.test(printer.paper), 'the ticket');
    assert.equal(seen.reports.length, 1);
    await until(() => poller.recent().length === 1, 'the list of what was printed');
    assert.equal(poller.recent()[0].title, 'Kitchen ticket');
    assert.doesNotMatch(JSON.stringify(poller.recent()), /Momo/);
});

test('it looks for printers when Nivas asks, and tells what it found', async (t) => {
    let asked = false, looks = 0;
    const seen = account(t, { printers: [{ ip: '10.0.0.5', port: 9100 }], search: () => asked });
    const found = [{ ip: '192.168.1.50', port: 9100, hostname: 'XP-80C' }];
    const poller = startPoller({ getConfig, getComputer: () => DESK, findPrinters: async () => { looks++; asked = false; return found; } });
    t.after(() => poller.stop());
    await until(() => seen.polls.length > 2, 'some polls');
    assert.equal(looks, 0);
    asked = true;
    await until(() => seen.reports.some((report) => report.found), 'the printers');
    assert.deepEqual(seen.reports.find((report) => report.found).found, found);
    assert.deepEqual(poller.found(), found);
    assert.equal(looks, 1);
});

test('ticket printers that do not announce themselves are found too, and office printers are not', async () => {
    const answers = new Set(['192.168.1.9', '192.168.1.50', '192.168.1.200']);
    const found = await findTicketPrinters({
        bases: ['192.168.1'], probe: async (ip, port) => port === 9100 && answers.has(ip),
        nameOf: async (ip) => (ip.endsWith('.200') ? 'bar-printer' : null),
        announced: async () => [{ ip: '192.168.1.50', port: 9100, hostname: 'XP-80C' }, { ip: '192.168.1.20', port: 631, hostname: 'Office laser' }],
    });
    assert.deepEqual(found.map(({ ip, hostname }) => [ip, hostname]), [['192.168.1.9', null], ['192.168.1.50', 'XP-80C'], ['192.168.1.200', 'bar-printer']]);
});

test('a computer keeps its number, and the name a person gives it', () => {
    const file = path.join(process.env.NIVAS_DEBUG_DIR, 'computer.json');
    const first = openComputer(file, 'DESKTOP-7K2P');
    assert.equal(first.get().name, 'DESKTOP-7K2P');
    first.rename('  Front\n desk ');
    const again = openComputer(file, 'DESKTOP-7K2P');
    assert.deepEqual(again.get(), { id: first.get().id, name: 'Front desk' });
    fs.writeFileSync(file, 'broken');
    assert.match(openComputer(file, '').get().id, /^[a-z0-9-]{36}$/);
});

test('a person hears once about trouble that lasts, and nothing about a short gap', async (t) => {
    const told = [];
    const notice = createNotice({ tell: ({ title }) => told.push(title), waitMs: 60 });
    t.after(() => notice.stop());
    const ok = { tone: 'ok', headline: 'Ready' }, off = { tone: 'warn', headline: 'Bar: not answering', sub: 'Switch it on.' };
    notice.update(off); notice.update(ok);
    await settle(); await settle();
    assert.deepEqual(told, []);
    for (let i = 0; i < 4; i++) { notice.update({ ...off }); await settle(); }
    assert.deepEqual(told, ['Bar: not answering']);
    notice.update(ok); notice.update(off);
    await settle(); await settle();
    assert.equal(told.length, 2);
});
