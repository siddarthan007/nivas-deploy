'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VirtualPrinter } = require('../src/debug-render');
const { buildInvoice, buildFolioInvoice, buildEvReceipt } = require('../src/render');

/** A small bill the way the server lays it out: every kind of line once. */
function slip(columns) {
    const pair = (label, value, style) => ({ ...style, cells: [{ text: label, width: columns - 14 }, { text: value, width: 14, align: 'right' }] });
    return {
        columns,
        lines: [
            { tall: true, bold: true, cells: [{ text: 'Hotel Annapurna View', width: columns, align: 'center' }] },
            { rule: '-' },
            { invert: true, bold: true, cells: [{ text: 'Copy of Original (1)', width: columns, align: 'center' }] },
            { cells: [] },
            pair('Chicken momo', '442.48'),
            { rule: '=' },
            pair('Total', 'NPR 16,190.00', { tall: true, bold: true }),
            { qr: '00020101021126410009fonepay.com' },
            { cells: [{ text: 'Powered by Nivas', width: columns, align: 'center' }] },
        ],
    };
}

const textOf = (line) => line.pieces.map((piece) => piece.text).join('');

for (const [paperWidth, columns] of [[80, 48], [58, 32]]) {
    for (const build of [buildInvoice, buildFolioInvoice, buildEvReceipt]) {
        test(`${build.name} prints the server's lines on ${paperWidth} mm paper and nothing else`, () => {
            const printer = new VirtualPrinter(paperWidth);
            build(printer, { slip: slip(columns), hotelName: 'Must not print', title: 'TAX INVOICE' }, paperWidth);
            const lines = printer.lines.filter((line) => line.type === 'text');

            assert.equal(lines.length, 8);
            assert.equal(textOf(lines[0]).trim(), 'Hotel Annapurna View');
            assert.equal(lines[0].size, 'tall');
            assert.ok(lines[0].pieces[0].bold);
            assert.equal(textOf(lines[1]), '-'.repeat(columns));
            assert.equal(textOf(lines[2]).length, columns);
            assert.ok(lines[2].pieces[0].invert);
            assert.equal(textOf(lines[3]), '');
            assert.equal(textOf(lines[4]), `${'Chicken momo'.padEnd(columns - 14)}${'442.48'.padStart(14)}`);
            assert.ok(!lines[4].pieces[0].bold);
            assert.equal(textOf(lines[6]), `${'Total'.padEnd(columns - 14)}${'NPR 16,190.00'.padStart(14)}`);
            assert.equal(lines[7].size, 'normal');
            assert.deepEqual(printer.lines.filter((line) => line.type !== 'text').map((line) => line.type), ['qr', 'cut']);
        });
    }
}

test('a bill laid out for other paper is drawn from its details instead', () => {
    const printer = new VirtualPrinter(58);
    buildInvoice(printer, { slip: slip(48), hotelName: 'Hotel Annapurna View', items: [], grandTotal: 100 }, 58);
    const text = printer.lines.filter((line) => line.type === 'text').map(textOf);
    assert.ok(text.every((line) => line.length <= 32));
    assert.ok(text.includes('TAX INVOICE'));
});

test('without a laid out bill, item rows still fit the paper', () => {
    const items = [{ name: 'Himalayan trout with buckwheat and seasonal greens', qty: 10, price: 12345.6, lineTotal: 123456 }];
    for (const [paperWidth, columns] of [[80, 48], [58, 32]]) {
        const printer = new VirtualPrinter(paperWidth);
        buildInvoice(printer, { hotelName: 'Hotel', items, grandTotal: 123456, currency: 'NPR' }, paperWidth);
        const rows = printer.lines.filter((line) => line.type === 'text').map(textOf);
        const row = rows.find((line) => line.endsWith('1,23,456.00'));
        assert.equal(row.length, columns);
        assert.match(row, / 10 /);
    }
});
