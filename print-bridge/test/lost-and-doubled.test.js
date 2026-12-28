'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const { Duplex } = require('node:stream');
const { READY, NO_PAPER, fakePrinter, fakeAccount, settle, until, job, getConfig } = require('./stand-in');
const { sendTicket } = require('../src/printer-link');
const { startPoller, getDedupFile } = require('../src/poller');
const { openJournal } = require('../src/print-journal');

const slip = (...words) => ({ columns: 48, lines: words.map((text) => ({ cells: [{ text, width: 48 }] })) });
const bill = (id, printer, content) => ({ ...job(id, printer), type: 'INVOICE', content });

/** Runs the poller until `check` holds. Starting it again is a restart of the bridge. */
async function run(check, what) {
    const poller = startPoller({ getConfig });
    try {
        await until(check, what);
        await until(() => !poller.isBusy(), 'nothing is printing');
    } finally {
        poller.stop();
    }
}

test('a bill cut short comes out again with the number the server gives the copy', async (t) => {
    let paperLeft = false;
    const desk = await fakePrinter({ status: ({ paper }) => (paper && !paperLeft ? NO_PAPER : READY) });
    t.after(desk.close);
    const acks = fakeAccount(t, [
        [bill('cut-1', desk, { slip: slip('Tax invoice', 'Total 24,590.00') })],
        [bill('cut-1', desk, { slip: slip('Tax invoice', 'Copy of Original (1)', 'Total 24,590.00'), reprint: true, reprintNumber: 1 })],
    ], { ack: async (body) => { paperLeft = true; return { marked: body.begun === true }; } });
    await run(() => acks.length === 2, 'the copy is acknowledged');
    assert.deepEqual(acks.map(({ ok, begun }) => [ok, !!begun]), [[false, true], [true, false]]);
    assert.equal(desk.paper.match(/Total 24,590\.00/g).length, 2);
    assert.equal(desk.paper.match(/Copy of Original/g).length, 1);
});

test('an older server gives no number, so the bridge marks the copy', async (t) => {
    let paperLeft = false;
    const desk = await fakePrinter({ status: ({ paper }) => (paper && !paperLeft ? NO_PAPER : READY) });
    t.after(desk.close);
    const same = { slip: slip('Tax invoice', 'Total 24,590.00') };
    const acks = fakeAccount(t, [[bill('old-1', desk, same)], [bill('old-1', desk, same)]], { ack: async () => { paperLeft = true; } });
    await run(() => acks.length === 2, 'the copy is acknowledged');
    const [original, copy] = desk.paper.split('Total 24,590.00');
    assert.doesNotMatch(original, /Copy of Original/);
    assert.match(copy, /Copy of Original/);
});

test('this computer stopped in the middle of a bill: after the restart it asks for a copy first', async (t) => {
    const desk = await fakePrinter();
    t.after(desk.close);
    openJournal().begin('stopped-1');
    const acks = fakeAccount(t, [
        [bill('stopped-1', desk, { slip: slip('Total 24,590.00') })],
        [bill('stopped-1', desk, { slip: slip('Copy of Original (1)', 'Total 24,590.00'), reprint: true })],
    ], { ack: async (body) => ({ marked: body.begun === true }) });
    await run(() => acks.length === 2, 'the copy is acknowledged');
    assert.deepEqual(acks.map(({ ok }) => ok), [false, true]);
    assert.equal(desk.paper.match(/Total/g).length, 1);
    assert.match(desk.paper, /Copy of Original \(1\)/);
});

test('this computer stopped in the middle of a kitchen ticket: it prints at once and says so', async (t) => {
    const kitchen = await fakePrinter();
    t.after(kitchen.close);
    openJournal().begin('stopped-2');
    const acks = fakeAccount(t, [[job('stopped-2', kitchen)]]);
    await run(() => acks.length === 1, 'the ticket is acknowledged');
    assert.equal(acks[0].ok, true);
    assert.match(kitchen.paper, /PRINTED AGAIN/);
});

test('this computer stopped before the server heard that it printed: it does not print again', async (t) => {
    const kitchen = await fakePrinter();
    t.after(kitchen.close);
    let answers = false;
    // The connection is gone at the moment of the ack.
    const acks = fakeAccount(t, [[job('heard-1', kitchen)], [job('heard-1', kitchen)]], { ack: async () => { if (!answers) throw new Error('offline'); } });
    const first = startPoller({ getConfig });
    await until(() => acks.length === 1, 'the ticket is printed');
    // It is on the disk by now, without a tidy end.
    assert.match(fs.readFileSync(getDedupFile(), 'utf8'), /heard-1/);
    answers = true;
    await until(() => acks.length === 2 && !first.isBusy(), 'the server heard of it');
    first.stop();
    acks.length = 0;
    fakeAccount(t, [[job('heard-1', kitchen)]]);
    const second = startPoller({ getConfig });
    await until(() => second.isConnected() && !second.isBusy(), 'the restarted bridge has answered');
    second.stop();
    assert.equal(kitchen.paper.match(/1x heard-1/g).length, 1);
});

test('a printer that was off prints the ticket later, and nothing says it is a copy', async (t) => {
    const kitchen = await fakePrinter();
    kitchen.close();
    await settle();
    const waiting = job('off-1', kitchen);
    const batches = [[waiting]];
    let again;
    const acks = fakeAccount(t, batches, {
        ack: async (body) => {
            if (body.ok) return;
            again = await fakePrinter();
            batches.push([job('off-1', again)]);
        },
    });
    await run(() => acks.length === 2, 'the ticket is acknowledged');
    again.close();
    assert.deepEqual(acks.map(({ ok, begun }) => [ok, !!begun]), [[false, false], [true, false]]);
    assert.doesNotMatch(again.paper, /PRINTED AGAIN/);
});

test('a ticket that waited longer than its lease is left to the queue, not printed by two computers', async (t) => {
    const realNow = Date.now;
    t.after(() => { Date.now = realNow; });
    // The connection to Nivas is lost for longer than a lease while the first ticket prints.
    const kitchen = await fakePrinter({ status: () => { if (Date.now === realNow) Date.now = () => realNow() + 100_000; return READY; } });
    t.after(kitchen.close);
    const batches = [[job('wait-1', kitchen), job('wait-2', kitchen)]];
    const acks = fakeAccount(t, batches);
    const poller = startPoller({ getConfig });
    try {
        await until(() => acks.length === 1 && !poller.isBusy(), 'the first ticket is done');
        assert.doesNotMatch(kitchen.paper, /1x wait-2/);
        batches.push([job('wait-2', kitchen)]);
        await until(() => acks.length === 2, 'the second ticket is claimed anew');
    } finally {
        poller.stop();
    }
    assert.equal(kitchen.paper.match(/1x wait-2/g).length, 1);
    assert.doesNotMatch(kitchen.paper, /PRINTED AGAIN/);
});

test('a connection that breaks while the ticket is sent counts as cut short', async (t) => {
    // The printer is gone with the first piece of the ticket; it never answers a question.
    t.mock.method(net, 'connect', () => {
        const socket = new Duplex({
            read() {},
            write(bytes, _, done) { done(bytes.length > 3 ? new Error('ECONNRESET') : null); },
        });
        setImmediate(() => socket.emit('connect'));
        return socket;
    });
    let started = false;
    await assert.rejects(
        sendTicket({ ip: '127.0.0.9', port: 9100 }, Buffer.from('two teas'), 10, () => { started = true; }),
        (err) => err.partlyPrinted && err.printerFault && /broke while the ticket was printing/.test(err.message),
    );
    assert.equal(started, true);
});
