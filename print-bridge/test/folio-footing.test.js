'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { printFolioInvoice } = require('../src/render');
const virtualPrinter = require('../src/virtual-printer');

async function render(payload) {
    const info = virtualPrinter.add('folio-test-' + Math.random().toString(36).slice(2), 80);
    await printFolioInvoice(info.ip, info.port, payload, 80);
    const out = virtualPrinter.getWithOutput(info.ip);
    virtualPrinter.remove(info.ip);
    return String(out.text || out.html || '');
}

const payload = {
    title: 'TAX INVOICE',
    hotelName: 'Test Hotel',
    invoiceNumber: 'INV-9',
    currency: 'NPR',
    lineItems: [
        { description: 'Room 102', quantity: 1, rate: 11946.9, amount: 11946.9, taxCategory: 'VAT', group: 'STAY' },
        { description: 'Overstay fee', quantity: 1, rate: 43805.3, amount: 43805.3, taxCategory: 'OUT_OF_SCOPE', group: 'OTHER' },
    ],
    exVat: 11946.9,
    extraCharges: 43805.3,
    vat: 1553.1,
    vatRate: '13%',
    luxuryFee: 238.94,
    luxuryFeeRate: '2%',
    grandTotal: 57544.24,
};

test('folio bill groups lines and prints every row that adds up to the total', async () => {
    const out = await render(payload);
    assert.match(out, /Room and dining/);
    assert.match(out, /Other charges/);
    assert.match(out, /No VAT/);
    assert.match(out, /Luxury fee 2%/);
    assert.match(out, /43,805\.30/);
    assert.match(out, /57,544\.24/);
    // Other charges sit above VAT, the order in which they add up.
    assert.ok(out.indexOf('Other charges', out.indexOf('ex-VAT')) < out.indexOf('VAT 13%'));
});
test('the source note follows the total and never adds VAT twice', async () => {
    const out = await render({ ...payload, vatSources: [
        { label: 'Rooms', amount: 1500 }, { label: 'Food and drink', amount: 53.1 },
    ] });
    assert.match(out, /VAT included in total/);
    assert.match(out, /Food and drink.*53\.10/);
    assert.ok(out.indexOf('57,544.24') < out.indexOf('VAT included in total'));
    assert.doesNotMatch(await render(payload), /VAT included in total/);
});

test('both paper widths retain issue details, rates, taxable sales and payment modes', async () => {
    for (const width of [58, 80]) {
        const info = virtualPrinter.add('tax-proof-' + width, width);
        try {
            await printFolioInvoice(info.ip, info.port, {
                ...payload, date: '2026-07-01', time: '00:05:00', dateBs: '2083-03-17',
                fiscalYear: '82/83', transactionDate: '2026-06-30', paymentMethod: 'CASH, CARD',
                guestPan: '123456789', taxableAmount: 11946.90, exemptAmount: 43805.30,
            }, width);
            const result = virtualPrinter.getWithOutput(info.ip);
            const text = String(result.text || result.html);
            for (const label of ['82/83', '2026-06-30', '2083-03-17', 'Rate:', '123456789', 'Taxable sales', 'Cash, Card']) {
                assert.ok(text.includes(label), label);
            }
        } finally {
            virtualPrinter.remove(info.ip);
        }
    }
});
