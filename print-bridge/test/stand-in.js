'use strict';

// Stand-ins for the tests: a printer and an account on this computer. No test
// ever reaches a real printer.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

process.env.NIVAS_DEBUG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nivas-print-test-'));
process.env.NIVAS_ALLOWED_PRINTER_CIDRS = '127.0.0.0/8';
process.on('exit', () => fs.rmSync(process.env.NIVAS_DEBUG_DIR, { recursive: true, force: true }));

const READY = [0x12, 0x12];
const NO_PAPER = [0x12, 0x72];
const COVER_OPEN = [0x16, 0x72];

// A printer on this PC. `status()` gives its answers to the two questions
// (offline causes, paper), or null to stay silent. `onAsk` can hang up instead.
async function fakePrinter({ status = () => READY, onAsk, host = '127.0.0.1' } = {}) {
    const printer = { questions: 0, paper: '' };
    const server = net.createServer((socket) => {
        socket.on('error', () => {});
        socket.on('data', (data) => {
            let rest = data;
            while (rest.length) {
                if (rest[0] === 0x10 && rest[1] === 0x04) {
                    printer.questions += 1;
                    if (onAsk) { onAsk(socket); return; }
                    const answer = status(printer);
                    if (answer) socket.write(Buffer.from([rest[2] === 2 ? answer[0] : answer[1]]));
                    rest = rest.subarray(3);
                } else {
                    const next = rest.indexOf(Buffer.from([0x10, 0x04]));
                    printer.paper += rest.subarray(0, next === -1 ? rest.length : next).toString('latin1');
                    rest = next === -1 ? Buffer.alloc(0) : rest.subarray(next);
                }
            }
        });
    });
    await new Promise((resolve) => server.listen(0, host, resolve));
    printer.address = { ip: host, port: server.address().port };
    printer.close = () => server.close();
    return printer;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

// The account the poller talks to: hands out one batch per poll, keeps the acks.
function fakeAccount(t, batches, { ack = async () => {} } = {}) {
    const acks = [];
    const realFetch = global.fetch;
    t.after(() => { global.fetch = realFetch; });
    global.fetch = async (url, options) => {
        if (url.endsWith('/poll')) return Response.json({ data: { jobs: batches.shift() || [] } });
        if (url.endsWith('/ack')) {
            const body = JSON.parse(options.body);
            acks.push(body);
            const data = await ack(body);
            return Response.json({ data: data || null });
        }
        return Response.json({ data: { ok: true } });
    };
    return acks;
}
let tokens = 0;
const job = (id, printer, content) => ({
    id, type: 'KOT', printerIp: printer.address.ip, printerPort: printer.address.port, paperWidth: 80,
    claimToken: String((tokens += 1)).padStart(32, '0'), content: { items: [{ name: id, qty: 1 }], ...content },
});
async function until(check, what) {
    for (let waited = 0; waited < 9000; waited += 50) {
        if (check()) return;
        await settle();
    }
    assert.fail(`timed out waiting until ${what}`);
}
const getConfig = () => ({ apiUrl: 'https://hotel.example', printKey: 'pbk_0123456789abcdef' });

module.exports = { READY, NO_PAPER, COVER_OPEN, fakePrinter, fakeAccount, settle, until, job, getConfig };
