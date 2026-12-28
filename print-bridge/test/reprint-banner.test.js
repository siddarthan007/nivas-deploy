'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { printInvoice, printFolioInvoice, printEvReceipt } = require('../src/render');
const virtualPrinter = require('../src/virtual-printer');

/**
 * Contract: every later print of a tax invoice carries its number from the
 * stored counter, in the tax office's words. The original has no mark, the
 * second print is "Copy of Original (1)", the third "Copy of Original (2)".
 */
async function renderJob(printer, payload, paperWidth) {
    const info = virtualPrinter.add('reprint-test-' + Math.random().toString(36).slice(2), paperWidth || 80);
    await printer(info.ip, info.port, payload, paperWidth || 80);
    const html = virtualPrinter.getWithOutput(info.ip).html || '';
    virtualPrinter.remove(info.ip);
    return html;
}

const basePayload = {
    title: 'TAX INVOICE',
    hotelName: 'Test Hotel',
    invoiceNumber: 'INV-1',
    lineItems: [{ name: 'Room', qty: 1, rate: 100, amount: 100 }],
    items: [{ name: 'Room', qty: 1, price: 100, lineTotal: 100 }],
    subtotal: 100,
    grandTotal: 113,
    vat: 13,
};

test('the original carries no copy mark', async () => {
    const html = await renderJob(printInvoice, { ...basePayload, reprint: false, reprintCount: 1, reprintNumber: 0 });
    assert.doesNotMatch(html, /Copy of Original/);
});

test('the first copy is numbered 1', async () => {
    const html = await renderJob(printInvoice, { ...basePayload, reprint: true, reprintCount: 2, reprintNumber: 1 });
    assert.match(html, /Copy of Original \(1\)/);
    assert.doesNotMatch(html, /Copy of Original \(2\)/);
});

test('the third copy is numbered 3 on a stay bill', async () => {
    const html = await renderJob(printFolioInvoice, { ...basePayload, reprint: true, reprintCount: 4, reprintNumber: 3 });
    assert.match(html, /Copy of Original \(3\)/);
});

test('a copy of an EV receipt is numbered too', async () => {
    const evPayload = {
        title: 'EV CHARGING RECEIPT',
        hotelName: 'Test Hotel',
        invoiceNumber: 'EV-1',
        items: [{ name: 'EV charging', qty: 1, price: 100, lineTotal: 100 }],
        lineItems: [{ name: 'EV charging', categoryName: 'EV Charging', quantity: 1, rate: 100, amount: 100 }],
        reprint: true,
        reprintCount: 2,
        reprintNumber: 1,
    };
    const html = await renderJob(printEvReceipt, evPayload);
    assert.match(html, /Copy of Original \(1\)/);
});
