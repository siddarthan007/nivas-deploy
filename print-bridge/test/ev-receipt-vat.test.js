'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { printEvReceipt } = require('../src/render');
const virtualPrinter = require('../src/virtual-printer');

/**
 * Contract: EV receipts are VAT-inclusive - the amount IS the total, with the
 * ex-VAT base and VAT split printed above a "TOTAL (VAT INCL.)" line so the
 * driver sees exactly what was billed for energy and what went to tax.
 */
async function renderEvReceipt(payload) {
    const info = virtualPrinter.add('ev-vat-' + Math.random().toString(36).slice(2), 80);
    await printEvReceipt(info.ip, info.port, payload, 80);
    const html = virtualPrinter.getWithOutput(info.ip).html || '';
    virtualPrinter.remove(info.ip);
    return html;
}

const basePayload = {
    title: 'EV CHARGING RECEIPT',
    hotelName: 'Test Hotel',
    invoiceNumber: 'EV-1',
    currency: 'NPR',
    vehicleNumber: 'BA 1 JA 1234',
    items: [{ name: 'EV charging', qty: 1, price: 707.96, lineTotal: 707.96 }],
    lineItems: [{ name: 'EV charging', categoryName: 'EV Charging', quantity: 1, price: 707.96, amount: 707.96 }],
    subtotal: 707.96,
    exVat: 707.96,
    vat: 92.04,
    vatRate: 0.13,
    grandTotal: 800,
    paid: 800,
    balance: 0,
    paymentStatus: 'PAID',
};

test('EV receipt renders the ex-VAT / VAT breakdown and a VAT-inclusive total', async () => {
    const html = await renderEvReceipt(basePayload);
    assert.match(html, /Ex-VAT\s+NPR 707\.96/);
    assert.match(html, /VAT \(13%\)\s+NPR 92\.04/);
    assert.match(html, /TOTAL \(VAT INCL\.\)\s+NPR 800\.00/);
});

test('EV receipt breakdown rows add up to the grand total (707.96 + 92.04 = 800)', async () => {
    const { exVat, vat, grandTotal } = basePayload;
    assert.equal(Math.round((exVat + vat) * 100) / 100, grandTotal);
});

test('EV receipt omits the VAT line when the payload has no tax (zero-rated)', async () => {
    const html = await renderEvReceipt({
        ...basePayload,
        exVat: 100,
        vat: 0,
        vatRate: 0,
        grandTotal: 100,
        subtotal: 100,
    });
    assert.match(html, /Ex-VAT\s+NPR 100\.00/);
    assert.doesNotMatch(html, /VAT \(/);
    assert.match(html, /TOTAL\s+NPR 100\.00/);
    assert.doesNotMatch(html, /TOTAL \(VAT INCL\.\)/);
});
