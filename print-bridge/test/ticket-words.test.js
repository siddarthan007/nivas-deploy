'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { printInvoice, printKot, words, STATUS_WORDS, METHOD_WORDS } = require('../src/render');
const virtualPrinter = require('../src/virtual-printer');

async function renderJob(printer, payload) {
    const info = virtualPrinter.add('words-test-' + Math.random().toString(36).slice(2), 80);
    await printer(info.ip, info.port, payload, 80);
    const html = virtualPrinter.getWithOutput(info.ip).html || '';
    virtualPrinter.remove(info.ip);
    return html;
}

test('payment codes print as words a guest can read', () => {
    assert.equal(words('PARTIAL', STATUS_WORDS), 'Part paid');
    assert.equal(words('ON_FOLIO', STATUS_WORDS), 'Charged to room bill');
    assert.equal(words('BANK_TRANSFER', METHOD_WORDS), 'Bank transfer');
    assert.equal(words('SOME_NEW_WALLET', METHOD_WORDS), 'Some new wallet');
    assert.equal(words('', METHOD_WORDS), '');
});

test('the receipt never shows a raw payment code', async () => {
    const html = await renderJob(printInvoice, {
        hotelName: 'Test Hotel', invoiceNumber: 'ORD-1', items: [{ name: 'Momo', qty: 1, lineTotal: 100 }],
        subtotal: 100, grandTotal: 113, vat: 13, paymentStatus: 'PARTIAL', paymentMethod: 'BANK_TRANSFER', paid: 50, balance: 63,
    });
    assert.match(html, /Part paid/);
    assert.match(html, /Bank transfer/);
    assert.doesNotMatch(html, /BANK_TRANSFER|PARTIAL/);
});

test('a later round on an open order is marked as added', async () => {
    const html = await renderJob(printKot, { station: 'Kitchen', orderNumber: 'ORD-2', table: 'T-01', items: [{ name: 'Chai', qty: 2 }], addOn: true });
    assert.match(html, /ADDED TO THE ORDER/);
    const first = await renderJob(printKot, { station: 'Kitchen', orderNumber: 'ORD-2', table: 'T-01', items: [{ name: 'Chai', qty: 2 }] });
    assert.doesNotMatch(first, /ADDED TO THE ORDER/);
});

test('the kitchen reads where it goes in the words of the screens, from an older server too', async () => {
    const dish = { station: 'Kitchen', items: [{ name: 'Momo', qty: 2 }] };
    const now = await renderJob(printKot, { ...dish, place: 'Takeaway for Pemba', order: '1042', orderNumber: 'ORD-20261225-1042' });
    assert.match(now, /Takeaway for Pemba/);
    assert.match(now, /Order 1042/);
    assert.doesNotMatch(now, /KOT|ORD-|N\/A/);
    assert.match(await renderJob(printKot, { ...dish, table: '4', room: 'N/A' }), /Table 4/);
    assert.match(await renderJob(printKot, { ...dish, table: 'N/A', room: '101' }), /Room 101/);
    assert.match(await renderJob(printKot, { ...dish, table: 'N/A', room: 'N/A', orderType: 'TAKEAWAY' }), /Takeaway/);
});

test('a cancelled ticket cannot be read as an order', async () => {
    const html = await renderJob(printKot, { station: 'Cancelled', place: 'Table 4', items: [{ name: 'Momo', qty: 2 }], cancelled: true });
    assert.match(html, /CANCELLED/);
    assert.match(html, /DO NOT COOK THIS/);
});
