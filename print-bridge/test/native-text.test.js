'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { printer: ThermalPrinter, types } = require('node-thermal-printer');
const { printText, printCells, setDrawer } = require('../src/native-text');
const { layoutPair, wrapLine } = require('../src/line-layout');
const { ReceiptPrinter } = require('../src/receipt-printer');
const { VirtualPrinter, renderJobToHtml } = require('../src/debug-render');
const { printKot } = require('../src/render');
const { validatePrintJob } = require('../src/protocol');

const NEPALI_ITEM = 'कुखुराको मःमः';
const RASTER = Buffer.from([0x1D, 0x76, 0x30, 0]);

// Stands in for the hidden window: every line comes back as two rows of dots.
function fakeDrawer(specs = []) {
    return async (spec) => {
        specs.push(spec);
        return { width: spec.dots, height: 2, bits: Buffer.alloc((spec.dots / 8) * 2, 0xAA).toString('base64'), src: 'data:image/png;base64,AAAA' };
    };
}
test.afterEach(() => setDrawer(null, () => {}));

// A printer on this PC that keeps what it was sent and never answers.
async function onPaper(print) {
    const chunks = [];
    let hungUp;
    const closed = new Promise((resolve) => { hungUp = resolve; });
    const server = net.createServer((socket) => {
        socket.on('data', (chunk) => chunks.push(chunk));
        socket.on('error', () => {});
        socket.on('close', hungUp);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        await print('127.0.0.1', server.address().port);
        await closed;
    } finally {
        server.close();
    }
    return Buffer.concat(chunks);
}

const libraryPrinter = (width) => new ThermalPrinter({ type: types.EPSON, interface: 'tcp://127.0.0.1:1', width });
const bytesOf = (p) => Buffer.from(p.getBuffer() || []);
const shown = (p) => p.lines.map((line) => (line.pieces ? line.pieces.map((piece) => piece.text).join('') : line.type));

test('printable ASCII leaves the bridge exactly as the printer library writes it', () => {
    for (const paper of [58, 80]) {
        const ours = new VirtualPrinter(paper);
        const width = paper === 58 ? 32 : 48;
        const theirs = libraryPrinter(width);
        const real = new ReceiptPrinter('127.0.0.1', 9100, paper);
        const start = bytesOf(real).length; // the code page command
        const long = 'Chicken tikka masala with extra butter naan, wrapped at the spaces it already has';
        for (const p of [ours, real]) {
            printText(p, long);
            printText(p, 'Subtotal', '1,234.00');
            printCells(p, [{ text: 'Momo', width: 16 }, { text: '2', width: 4, align: 'center' }, { text: '500.00', width: 12, align: 'right' }]);
        }
        theirs.println(long);
        theirs.leftRight('Subtotal', '1,234.00');
        theirs.println('Momo             2        500.00');
        assert.deepEqual(bytesOf(real).subarray(start), bytesOf(theirs));
        assert.deepEqual(shown(ours), theirs.getText().trimEnd().split('\n'));
    }
});

test('a Nepali line is one picture in its place between the printed lines', async () => {
    const specs = [];
    setDrawer(fakeDrawer(specs));
    const sent = await onPaper(async (ip, port) => {
        const p = new ReceiptPrinter(ip, port, 58);
        p.println('before');
        p.bold(true);
        printText(p, NEPALI_ITEM, '500.00');
        p.bold(false);
        p.println('after');
        await p.execute();
    });
    const at = sent.indexOf(RASTER);
    assert.ok(at > sent.indexOf('before') && at < sent.indexOf('after'));
    // 384 dots is 48 bytes a row, two rows high.
    assert.deepEqual([...sent.subarray(at + 4, at + 8)], [48, 0, 2, 0]);
    assert.deepEqual(sent.subarray(at + 8, at + 8 + 96), Buffer.alloc(96, 0xAA));
    assert.equal(specs.length, 1);
    assert.deepEqual(
        { dots: specs[0].dots, bold: specs[0].bold, tall: specs[0].tall, label: specs[0].label, value: specs[0].value },
        { dots: 384, bold: true, tall: false, label: NEPALI_ITEM, value: '500.00' },
    );
});

test('when drawing fails the ticket prints as before, with "?", and the log says so once', async () => {
    const logged = [];
    setDrawer(async () => { throw new Error('window closed'); }, (line) => logged.push(line));
    const print = (text) => async (ip, port) => {
        const p = new ReceiptPrinter(ip, port, 80);
        printText(p, text);
        printText(p, text);
        await p.execute();
    };
    const sent = await onPaper(print('चिया tea'));
    assert.equal(sent.indexOf(RASTER), -1);
    assert.match(sent.toString('latin1'), /\?{4} tea\n\?{4} tea\n/);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /could not be drawn.*window closed/);

    // A picture with missing dots is not sent either.
    setDrawer(async (spec) => ({ width: spec.dots, height: 5, bits: 'AAAA', src: '' }));
    assert.equal((await onPaper(print('चिया'))).indexOf(RASTER), -1);
});

test('the preview shows the same picture, or the same plain line, as the paper', async () => {
    const preview = () => {
        const p = new VirtualPrinter(80);
        printText(p, NEPALI_ITEM);
        return p.render();
    };
    setDrawer(fakeDrawer());
    assert.match(await preview(), /<img src="data:image\/png;base64,AAAA"/);
    setDrawer(async () => { throw new Error('no window'); });
    const plain = await preview();
    assert.doesNotMatch(plain, /<img/);
    assert.match(plain, /\?{8} \?{4}/);
});

test('columns keep their boxes, drawn or plain, and an inverted line is a full bar', () => {
    const specs = [];
    setDrawer(fakeDrawer(specs));
    const p = new VirtualPrinter(58);
    printCells(p, [{ text: 'दाल भात', width: 18 }, { text: '1', width: 4, align: 'center' }, { text: '250.00', width: 10, align: 'right' }]);
    assert.deepEqual(specs[0].cells.map((cell) => [cell.text, cell.width, cell.align]),
        [['दाल भात', 18, undefined], ['1', 4, 'center'], ['250.00', 10, 'right']]);
    p.invert(true);
    printCells(p, [{ text: 'REPRINT 1', width: 32, align: 'center' }]);
    p.invert(false);
    printCells(p, []);
    assert.deepEqual(shown(p).slice(1), ['           REPRINT 1            ', '']);
});

test('a value shares the last line of its label or gets a line of its own, never less than one space apart', () => {
    const rows = (label, value, width) => layoutPair(label, value, width, 1, (text) => text.length);
    assert.deepEqual(rows('Room & dining ex-VAT', '12,345.00', 32), [['Room & dining ex-VAT', '12,345.00']]);
    assert.deepEqual(rows('Room & dining ex-VAT', 'NPR 12,345.00', 32), [['Room & dining ex-VAT', ''], ['', 'NPR 12,345.00']]);
    assert.deepEqual(rows('Payment received in advance at the front desk', '5,000.00', 32),
        [['Payment received in advance at', ''], ['the front desk', '5,000.00']]);
});

test('a word longer than the line breaks between letters, never inside one', () => {
    const word = 'क्षत्रियहरूको';
    const letters = [...new Intl.Segmenter('ne', { granularity: 'grapheme' }).segment(word)].map(({ segment }) => segment);
    const lines = wrapLine(word, 5, (text) => text.length);
    assert.equal(lines.join(''), word);
    let rest = letters;
    for (const line of lines) {
        const taken = [];
        while (taken.join('') !== line) {
            assert.ok(rest.length, `"${line}" splits a letter`);
            taken.push(rest[0]);
            rest = rest.slice(1);
        }
    }
});

test('a Nepali kitchen ticket draws the names and notes and prints the rest as text', async () => {
    for (const [paper, dots] of [[58, 384], [80, 576]]) {
        const specs = [];
        setDrawer(fakeDrawer(specs));
        const sent = await onPaper((ip, port) => printKot(ip, port, {
            hotelName: 'Hotel Himalaya', station: 'भान्सा', receiptNumber: 'K-7', table: 'छत १', date: '25/12/2026', time: '09:05',
            guestName: 'सिद्धार्थ', items: [{ name: NEPALI_ITEM, qty: 2, notes: 'प्याज\nनहाल्नुहोस्', modifiers: [{ name: 'थप अचार' }] }, { name: 'Milk tea', qty: 1 }],
            notes: 'छिटो please',
        }, paper));
        assert.deepEqual(specs.map((spec) => spec.label), [
            'भान्सा', 'Table छत १', 'Guest: सिद्धार्थ', `2x ${NEPALI_ITEM}`, '>> प्याज नहाल्नुहोस्', '+ थप अचार', 'NOTE: छिटो please',
        ]);
        assert.ok(specs.every((spec) => spec.dots === dots));
        assert.equal(specs[0].tall, true);
        const text = sent.toString('latin1');
        assert.match(text, /Hotel Himalaya\n/);
        assert.match(text, /1x Milk tea\n/);
        assert.doesNotMatch(text, /\?/);
    }
});

test('a long bill of ready-made lines passes the job check', () => {
    const slip = (count) => ({ columns: 48, lines: Array.from({ length: count }, () => ({ cells: [{ text: NEPALI_ITEM, width: 48 }] })) });
    const job = (count) => ({ type: 'FOLIO_INVOICE', printerIp: '192.168.1.20', paperWidth: 80, content: { slip: slip(count) } });
    assert.equal(validatePrintJob(job(900)), null);
    assert.match(validatePrintJob(job(5000)), /too many entries/);
});

test('print history draws Nepali too', async () => {
    setDrawer(fakeDrawer());
    const html = await renderJobToHtml({ type: 'KOT', paperWidth: 80, payload: { items: [{ name: NEPALI_ITEM, qty: 1 }] } });
    assert.match(html, /<img src="data:image\/png/);
});
