'use strict';

const test = require('node:test');
const os = require('node:os');
const assert = require('node:assert/strict');
const net = require('node:net');
const { READY, NO_PAPER, COVER_OPEN, fakePrinter, fakeAccount, settle, until, job, getConfig } = require('./stand-in');
const { sendTicket } = require('../src/printer-link');
const { startPoller } = require('../src/poller');

const TICKET = Buffer.from('two teas\n');

test('a printer that never answers prints as before, and is not asked again', async () => {
    const printer = await fakePrinter({ status: () => null });
    await sendTicket(printer.address, TICKET, 10);
    await sendTicket(printer.address, TICKET, 10);
    await settle();
    assert.equal(printer.paper, 'two teas\n'.repeat(2));
    assert.equal(printer.questions, 1);
    printer.close();
});

test('a printer that hangs up on the question still gets its ticket', async () => {
    const printer = await fakePrinter({ onAsk: (socket) => socket.destroy() });
    await sendTicket(printer.address, TICKET, 10);
    await settle();
    assert.equal(printer.paper, 'two teas\n');
    printer.close();
});

test('an answer that comes late does not reset the connection while the ticket prints', async () => {
    let resetBy = null;
    let paper = '';
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        socket.on('error', (err) => { resetBy = err.code; });
        socket.on('data', (data) => { paper += data.toString('latin1'); });
        // The first late byte triggers a reset, the second one shows it.
        setTimeout(() => socket.write(Buffer.from([0x12])), 800);
        setTimeout(() => socket.end(Buffer.from([0x12])), 900);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await sendTicket({ ip: '127.0.0.1', port: server.address().port }, TICKET, 10);
    await new Promise((resolve) => server.close(resolve)); // once the printer is done with the connection
    assert.equal(resetBy, null);
    assert.match(paper, /two teas\n$/);
});

test('no paper or an open cover before printing: nothing is sent and staff are told what to do', async () => {
    let answer = READY;
    const printer = await fakePrinter({ status: () => answer });
    await sendTicket(printer.address, TICKET, 10);
    for (const [now, message] of [
        [NO_PAPER, 'The printer at 127.0.0.1 is out of paper. Put in a new roll, then print this ticket again.'],
        [COVER_OPEN, 'The printer at 127.0.0.1 has its cover open. Close the cover, then print this ticket again.'],
    ]) {
        answer = now;
        await assert.rejects(sendTicket(printer.address, TICKET, 10), (err) => err.message === message && !err.partlyPrinted);
    }
    await settle();
    assert.equal(printer.paper, 'two teas\n');
    printer.close();
});

test('paper that runs out during the ticket fails it instead of counting it as printed', async () => {
    const printer = await fakePrinter({ status: ({ paper }) => (paper ? NO_PAPER : READY) });
    await assert.rejects(sendTicket(printer.address, TICKET, 10), (err) => /out of paper/.test(err.message) && err.partlyPrinted);
    printer.close();
});

test('a printer that has only ever reported trouble keeps printing: its sensor may be faulty', async () => {
    const printer = await fakePrinter({ status: () => NO_PAPER });
    await sendTicket(printer.address, TICKET, 10);
    await settle();
    assert.equal(printer.paper, 'two teas\n');
    printer.close();
});

test('an address with no printer still fails', async () => {
    const printer = await fakePrinter();
    printer.close();
    await assert.rejects(sendTicket(printer.address, TICKET, 10));
});

test('an unfinished job holds up neither the next poll nor another station, and never prints twice', async (t) => {
    // The queue goes by address. macOS has no second one of its own, so there it is the one in the network.
    const network = Object.values(os.networkInterfaces()).flat().find((it) => it.family === 'IPv4' && !it.internal)?.address;
    const kitchen = await fakePrinter({ host: process.platform === 'darwin' ? network : '127.0.0.2' });
    const bar = await fakePrinter();
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    const acks = fakeAccount(t, [[job('kitchen-1', kitchen)], [job('kitchen-1', kitchen), job('bar-1', bar)]],
        { ack: (body) => (body.jobId === 'kitchen-1' ? held : undefined) });
    const poller = startPoller({ getConfig });
    try {
        await until(() => acks.some((ack) => ack.jobId === 'bar-1'), 'the bar ticket is done');
        assert.match(bar.paper, /1x bar-1/);
        assert.equal(poller.isBusy(), true, 'an update must still wait for the kitchen job');
        release();
        await until(() => !poller.isBusy(), 'everything is finished');
        assert.equal(kitchen.paper.match(/1x kitchen-1/g).length, 1);
    } finally {
        poller.stop();
        kitchen.close();
        bar.close();
    }
});

test('a kitchen ticket cut short by the paper comes out again and says so', async (t) => {
    let paperLeft = true;
    const kitchen = await fakePrinter({ status: ({ paper }) => (paper && !paperLeft ? NO_PAPER : READY) });
    paperLeft = false;
    const acks = fakeAccount(t, [[job('short-1', kitchen)], [job('short-1', kitchen)]], {
        // Staff put in a new roll before the retry.
        ack: async (body) => { if (!body.ok) paperLeft = true; },
    });
    const poller = startPoller({ getConfig });
    try {
        await until(() => acks.length === 2, 'the retry is acknowledged');
        assert.deepEqual(acks.map((ack) => ack.ok), [false, true]);
        assert.match(acks[0].error, /out of paper/);
        const [first, second] = kitchen.paper.split('Dishes: 1');
        assert.doesNotMatch(first, /PRINTED AGAIN/);
        assert.match(second, /PRINTED AGAIN/);
    } finally {
        poller.stop();
        kitchen.close();
    }
});
