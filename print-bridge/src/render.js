'use strict';

// ESC/POS rendering for the Nivas Print Bridge.
// One place builds every ticket (KOT, invoice/receipt, test) via
// node-thermal-printer, so layout stays consistent across job types and the
// backend only has to supply structured data - never raw bytes.

const virtualPrinter = require('./virtual-printer');
const { ReceiptPrinter } = require('./receipt-printer');
const { printText, printCells, asciiSafe, isPlain } = require('./native-text');

function newPrinter(ip, port, paperWidth) {
    // Paper simulators: same interface, no network - output goes to print preview
    if (virtualPrinter.isVirtual(ip)) {
        const info = virtualPrinter.get(ip);
        const pw = paperWidth || (info && info.paperWidth) || 80;
        return new virtualPrinter.VirtualPrinterAdapter(ip, port, pw);
    }
    return new ReceiptPrinter(ip, port, paperWidth);
}

// Lakh grouping ("NPR 1,23,456.70"), the same as every other copy of a bill.
const money = (n, cur) => {
    const value = Number(n);
    const safe = Number.isFinite(value) ? value : 0;
    const text = safe.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${cur || ''}${text}`.trim();
};

// Words, not database codes, on anything a guest or cook reads. Unknown codes
// fall back to sentence case so a new method still prints legibly.
const STATUS_WORDS = {
    PAID: 'Paid',
    PARTIAL: 'Part paid',
    UNPAID: 'Not paid',
    ON_FOLIO: 'Charged to room bill',
    'BILLED TO ROOM': 'Charged to room bill',
    CREDIT: 'On credit',
    REFUNDED: 'Refunded',
};
const METHOD_WORDS = {
    CASH: 'Cash',
    CARD: 'Card',
    FONEPAY: 'Fonepay',
    ESEWA: 'eSewa',
    KHALTI: 'Khalti',
    BANK_TRANSFER: 'Bank transfer',
    ROOM_CHARGE: 'Room bill',
    COMP: 'Complimentary',
    CREDIT: 'Credit',
    CHEQUE: 'Cheque',
    MIXED: 'Split',
};
function words(code, map) {
    if (code == null || code === '') return '';
    const key = String(code).trim().toUpperCase();
    if (map[key]) return map[key];
    const plain = String(code).replace(/_/g, ' ').trim().toLowerCase();
    return plain.charAt(0).toUpperCase() + plain.slice(1);
}

function resetPrinter(p) {
    if (p && typeof p.initHardware === 'function') p.initHardware();
}

// Wrap text to fit within a max character width, returning an array of lines.
// Long words that exceed maxChars are hard-broken so nothing gets truncated.
function wrapText(text, maxChars) {
    const words = asciiSafe(text).split(/\s+/);
    const lines = [];
    let line = '';
    for (const w of words) {
        if (!w) continue;
        // Hard-break words longer than maxChars
        let remaining = w;
        while (remaining.length > maxChars) {
            if (line.length > 0) {
                lines.push(line);
                line = '';
            }
            lines.push(remaining.slice(0, maxChars));
            remaining = remaining.slice(maxChars);
        }
        if (!remaining) continue;
        if (line.length === 0) {
            line = remaining;
        } else if (line.length + 1 + remaining.length <= maxChars) {
            line += ' ' + remaining;
        } else {
            lines.push(line);
            line = remaining;
        }
    }
    if (line) lines.push(line);
    return lines.length > 0 ? lines : [''];
}

async function flush(p, ip, port, onStart) {
    // Paper simulators resolve immediately - no TCP socket
    if (virtualPrinter.isVirtual(ip)) {
        return p.execute();
    }
    try {
        await p.execute(onStart);
    } catch (err) {
        // The printer itself said what is wrong (no paper, cover open).
        if (err && err.printerFault) throw err;
        throw new Error(`Printer not reachable at ${ip}:${port || 9100}${err && err.message ? ` (${err.message})` : ''}`);
    }
}

/** Where a ticket goes, from a server that does not say it in words yet. */
function placeOf(d) {
    const named = (value) => value && value !== 'N/A';
    const room = named(d.room) ? `Room ${d.room}` : '';
    if (named(d.table)) return `Table ${d.table}${room ? `, ${room.toLowerCase()}` : ''}`;
    return room || (d.orderType && d.orderType !== 'DINE_IN' ? words(d.orderType, {}) : '');
}

/**
 * The ticket for the kitchen or the bar. A cook reads the station, the table and
 * the dishes from an arm's length; everything else is small, to save paper.
 */
function buildKot(p, payload, paperWidth) {
    resetPrinter(p);
    const d = payload || {};
    const date = asciiSafe(d.date || new Date().toLocaleDateString('en-GB'));
    const time = asciiSafe(d.time || new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
    const width = paperWidth === 58 ? 32 : 48;
    // What was ordered and how: spaces tidied, wrapped by words.
    const printWords = (text) => {
        const tidy = String(text).replace(/\s+/g, ' ').trim();
        for (const line of isPlain(tidy) ? wrapText(tidy, width) : [tidy]) printText(p, line);
    };
    const printLarge = (text) => {
        p.setTextDoubleHeight();
        p.bold(true);
        printWords(text);
        p.setTextNormal();
        p.bold(false);
    };
    const printBand = (text) => {
        p.invert(true);
        p.bold(true);
        p.println(` ${text} `);
        p.bold(false);
        p.invert(false);
    };

    p.alignCenter();
    if (d.hotelName) { p.bold(true); printText(p, d.hotelName); p.bold(false); }
    printLarge(String(d.station || 'Kitchen').toUpperCase());
    if (d.cancelled) printBand('DO NOT COOK THIS');
    // The first ticket may lie on the pass already.
    if (d.reprint) printBand('PRINTED AGAIN');
    // A second round for a table already eating: it is not a new order.
    if (d.addOn) printBand('ADDED TO THE ORDER');
    p.drawLine();

    p.alignLeft();
    const place = d.place || placeOf(d);
    if (place) printLarge(place);
    const number = d.order || d.receiptNumber || d.orderNumber;
    printCells(p, [
        { text: number ? `Order ${number}` : 'Order', width: width - 10 },
        { text: time, width: 10, align: 'right' },
    ]);
    p.println(date);
    if (d.guestName) printText(p, `Guest: ${d.guestName}`);
    if (d.waiterName) printText(p, `Taken by: ${d.waiterName}`);
    p.drawLine();

    const items = Array.isArray(d.items) ? d.items : [];
    for (const it of items) {
        const qty = it.qty != null ? it.qty : (it.quantity != null ? it.quantity : 1);
        p.bold(true);
        printWords(`${qty}x ${it.name || 'Item'}`);
        p.bold(false);
        if (it.notes) printWords(`>> ${it.notes}`);
        for (const m of (Array.isArray(it.modifiers) ? it.modifiers : [])) {
            printWords(`+ ${typeof m === 'string' ? m : (m.name || '')}`);
        }
    }

    if (d.notes) {
        p.drawLine();
        p.bold(true);
        printWords(`NOTE: ${d.notes}`);
        p.bold(false);
    }

    p.drawLine();
    p.bold(true);
    p.println(`Dishes: ${items.reduce((s, it) => s + Number(it.qty != null ? it.qty : (it.quantity != null ? it.quantity : 1)), 0)}`);
    p.bold(false);
    p.cut();
}

async function printKot(ip, port, payload, paperWidth, onStart) {
    const p = newPrinter(ip, port, paperWidth);
    buildKot(p, payload, paperWidth);
    await flush(p, ip, port, onStart);
}

/**
 * Invoice / receipt. Full money breakdown including non-menu extra charges,
 * discount, legacy service charge, VAT, payment + balance.
 *
 * Visual hierarchy (most → least important):
 *   Hotel name     = double height + bold (branding)
 *   TABLE / ROOM   = double height + bold (waiter/biller reference)
 *   Invoice number = bold (legal reference)
 *   Item table     = normal with bold header row
 *   TOTAL          = quad area + bold (customer's eyes go here)
 *   Balance Due    = double height + bold (if unpaid)
 *   Everything else = normal
 */
function printIssueDetails(p, d, date, time) {
    p.println(`Issued: ${date} ${time}`);
    if (d.dateBs) p.println(`BS: ${asciiSafe(d.dateBs)}${d.fiscalYear ? '  FY: ' + asciiSafe(d.fiscalYear) : ''}`);
    if (d.transactionDate) p.println(`Transaction: ${asciiSafe(d.transactionDate)}`);
}

function printTaxBases(d, row, cur) {
    if (d.taxableAmount != null && d.vat) row('Taxable sales', money(d.taxableAmount, cur));
    if (d.exemptAmount > 0) row('No VAT', money(d.exemptAmount, cur));
}

function printCopyMark(p, copy = 0) {
    p.alignCenter();
    p.bold(true);
    p.invert(true);
    p.println(` Copy of Original${copy > 0 ? ` (${copy})` : ''} `);
    p.invert(false);
    p.bold(false);
}

/**
 * A bill the server has already laid out for this paper. Screens, the app and
 * PDFs draw the same lines (packages/shared-utils/src/bill-document.ts), so a
 * bill is changed there and never here. Returns false for a payload without
 * one, from a server or a queue that predates it.
 */
function printSlip(p, { slip, markedHere }, paperWidth) {
    if (!slip || !Array.isArray(slip.lines) || slip.columns !== (paperWidth === 58 ? 32 : 48)) return false;
    resetPrinter(p);
    // Cut short before, and the server did not lay it out again with the number of the copy.
    if (markedHere) printCopyMark(p);
    p.alignLeft();
    for (const line of slip.lines) {
        if (line.qr) {
            p.alignCenter();
            p.printQR(String(line.qr), { cellSize: paperWidth === 58 ? 4 : 6, correction: 'M' });
            p.alignLeft();
        } else if (line.rule) {
            p.println(line.rule.repeat(slip.columns));
        } else {
            // The size command switches bold off, so it goes first.
            if (line.tall) p.setTextDoubleHeight();
            if (line.bold) p.bold(true);
            if (line.invert) p.invert(true);
            printCells(p, line.cells);
            if (line.invert) p.invert(false);
            if (line.bold) p.bold(false);
            if (line.tall) p.setTextNormal();
        }
    }
    p.cut();
    return true;
}

/** One line of the item table, in whole columns so it always fills the paper exactly. */
function printItemRow(p, width, name, qty, amount, heading) {
    const [qtyWidth, amountWidth] = width === 32 ? [4, 12] : [6, 14];
    const nameWidth = width - qtyWidth - amountWidth;
    const nameLines = wrapText(name, nameWidth - 1);
    if (heading) p.bold(true);
    nameLines.forEach((text, index) => printCells(p, index ? [{ text, width }] : [
        { text, width: nameWidth },
        { text: String(qty), width: qtyWidth, align: 'center' },
        { text: amount, width: amountWidth, align: 'right' },
    ]));
    if (heading) p.bold(false);
}

function buildInvoice(p, payload, paperWidth) {
    const d = payload || {};
    if (printSlip(p, d, paperWidth)) return;
    resetPrinter(p);
    const cur = d.currency ? `${asciiSafe(d.currency)} ` : '';
    const date = asciiSafe(d.date || new Date().toLocaleDateString('en-GB'));
    const time = asciiSafe(d.time || new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
    const is58 = paperWidth === 58;
    const width = is58 ? 32 : 48;

    // ── Header: hotel name (big) + address + PAN/VAT ─────────────────────────
    p.alignCenter();
    if (d.hotelName) {
        p.setTextDoubleHeight();
        p.bold(true);
        p.println(asciiSafe(d.hotelName));
        p.setTextNormal();
        p.bold(false);
    }
    if (d.hotelAddress) p.println(asciiSafe(d.hotelAddress));
    if (d.hotelPhone) p.println(`Tel: ${asciiSafe(d.hotelPhone)}`);
    if (d.panVat) p.println(asciiSafe(d.panVat));
    p.drawLine();
    p.bold(true);
    p.println(asciiSafe(d.title || 'TAX INVOICE'));
    if (d.reprint) printCopyMark(p, Number(d.reprintNumber ?? 0));
    p.bold(false);
    p.drawLine();

    // ── Invoice number + date (bold - legal reference) ───────────────────────
    p.alignLeft();
    p.bold(true);
    p.println(`${d.orderNumber ? 'Order' : 'Invoice'}: ${d.invoiceNumber || d.orderNumber || 'N/A'}`);
    p.bold(false);
    if (d.orderRef) p.println(`Order: ${asciiSafe(d.orderRef)}`);
    printIssueDetails(p, d, date, time);
    if (d.customerName) p.println(`Customer: ${asciiSafe(d.customerName)}`);
    if (d.buyerPan) p.println(`Buyer PAN: ${asciiSafe(d.buyerPan)}`);

    // ── TABLE / ROOM - double height + bold (critical for waiter/biller) ─────
    const hasTable = d.table && d.table !== 'N/A';
    const hasRoom = d.room && d.room !== 'N/A';
    if (hasTable || hasRoom) {
        p.newLine();
        p.setTextDoubleHeight();
        p.bold(true);
        if (hasTable && hasRoom) {
            p.println(`TABLE ${d.table}  |  ROOM ${d.room}`);
        } else if (hasTable) {
            p.println(`TABLE ${d.table}`);
        } else {
            p.println(`ROOM ${d.room}`);
        }
        p.setTextNormal();
        p.bold(false);
    }
    if (d.waiterName) p.println(`Server: ${d.waiterName}`);
    p.drawLine();

    // ── Item table: bold header + aligned columns ────────────────────────────
    const items = Array.isArray(d.items) ? d.items : [];
    printItemRow(p, width, 'Item', 'Qty', 'Amount', true);
    p.drawLine();
    for (const [index, it] of items.entries()) {
        const qty = it.qty != null ? it.qty : (it.quantity != null ? it.quantity : 1);
        const line = it.lineTotal != null ? it.lineTotal : Number(it.price || 0) * Number(qty || 0);
        printItemRow(p, width, `${index + 1}. ${it.name || ''}`, qty, money(line));
        if (it.price != null) p.println(`  Rate: ${money(it.price, cur)}`);
        if (it.notes) {
            const noteLines = wrapText(`   * ${it.notes}`, width);
            for (const nl of noteLines) p.println(nl);
        }
    }
    p.drawLine();

    // ── Money breakdown ──────────────────────────────────────────────────────
    const row = (label, val) => p.leftRight(label, val);
    const exVat = d.exVat != null ? d.exVat : d.subtotal;
    if (exVat != null) row('Ex-VAT', money(exVat, cur));
    for (const ex of (Array.isArray(d.extraCharges) ? d.extraCharges : [])) {
        row(String(ex.name || 'Charge'), money(ex.amount, cur));
    }
    if (d.discount) row('Discount', `-${money(d.discount, cur)}`);
    if (d.serviceCharge) row('Historical adjustment', money(d.serviceCharge, cur));
    // Only render a tax line when it actually applies (Nepal POS style - a 0-rate
    // tax never appears).
    printTaxBases(d, row, cur);
    if (d.vat) row(`VAT${d.vatRate ? ` (${d.vatRate})` : ''}`, money(d.vat, cur));
    if (d.luxuryFee) row(`Luxury fee${d.luxuryFeeRate ? ' ' + d.luxuryFeeRate : ''}`, money(d.luxuryFee, cur));
    if (d.tourismTax) row('Tourism Tax', money(d.tourismTax, cur));

    // ── TOTAL - double height + bold, framed by double lines (customer's eyes) ─
    p.println('='.repeat(width));
    p.setTextDoubleHeight();
    p.bold(true);
    p.leftRight(d.vat ? 'TOTAL (VAT INCL.)' : 'TOTAL', money(d.grandTotal != null ? d.grandTotal : d.subtotal, cur));
    p.setTextNormal();
    p.bold(false);
    p.println('='.repeat(width));

    if (d.vat && Array.isArray(d.vatSources) && d.vatSources.length) {
        p.println('VAT included in total');
        for (const source of d.vatSources) row(source.label, money(source.amount, cur));
        p.println('-'.repeat(width));
    }

    // ── Payment status + balance (bold if balance due) ───────────────────────
    if (Number(d.refunded) > 0) row('Refunded', `-${money(d.refunded, cur)}`);
    if (d.paid != null && Number(d.paid) > 0) row('Paid', money(d.paid, cur));
    if (d.balance != null && Number(d.balance) > 0) {
        p.setTextDoubleHeight();
        p.bold(true);
        p.leftRight('BALANCE DUE', money(d.balance, cur));
        p.setTextNormal();
        p.bold(false);
    }
    p.alignLeft();
    if (d.paymentStatus) { p.bold(true); p.println(`Payment: ${words(d.paymentStatus, STATUS_WORDS)}`); p.bold(false); }
    if (d.paymentMethod) p.println(`Mode: ${String(d.paymentMethod).split(',').map(method => words(method, METHOD_WORDS)).join(', ')}`);

    // ── QR code (orders with balance due) ─────────────────────────────────────
    if (d.qr && d.qr.qrMessage) {
        p.drawLine();
        p.alignCenter();
        p.newLine(); // Quiet zone for QR scanners

        // Shared label
        p.bold(true);
        p.println(asciiSafe(d.qr.label || 'Scan to pay'));
        p.bold(false);
        p.newLine(); // Gap between label and QR code

        // Native ESC/POS QR (dynamic Fonepay or static with raw qrString).
        // cellSize 4 fits comfortably on 58mm paper; cellSize 6 is crisp on 80mm.
        try {
            p.printQR(d.qr.qrMessage, {
                cellSize: is58 ? 4 : 6,
                correction: 'M',
                model: 2,
            });
        } catch (e) {
            // Invalid input fallback - print raw string.
            p.println(asciiSafe(d.qr.qrMessage));
        }

        if (d.qr.prn) p.println(`Ref: ${asciiSafe(d.qr.prn)}`);
        if (d.qr.type === 'dynamic') p.println('Valid for 30 minutes');

        // Shared amount (double height for visibility)
        p.newLine();
        p.setTextDoubleHeight();
        p.println(`Amount: ${money(d.qr.amount, cur)}`);
        p.setTextNormal();
        p.newLine(); // Quiet zone bottom

        p.alignLeft();
    }

    // ── Footer ───────────────────────────────────────────────────────────────
    p.alignCenter();
    p.newLine();
    p.println(asciiSafe(d.footer || 'Thank you! Please visit again.'));
    if (d.fiscalNote) { p.alignCenter(); p.println(asciiSafe(d.fiscalNote)); }
    if (d.printedBy) p.println(`Printed by: ${asciiSafe(d.printedBy)}`);
    p.newLine();
    p.println('Powered by Nivas');
    p.cut();
}

async function printInvoice(ip, port, payload, paperWidth, onStart) {
    const p = newPrinter(ip, port, paperWidth);
    buildInvoice(p, payload, paperWidth);
    await flush(p, ip, port, onStart);
}

/**
 * Folio invoice (room stay / event booking). Same visual style as buildInvoice
 * but accepts lineItems with description/qty/rate/amount instead of named items,
 * and includes check-in/out dates, room number/type, and all charge types.
 */
function buildFolioInvoice(p, payload, paperWidth) {
    const d = payload || {};
    if (printSlip(p, d, paperWidth)) return;
    resetPrinter(p);
    const cur = d.currency ? `${asciiSafe(d.currency)} ` : '';
    const date = asciiSafe(d.date || new Date().toLocaleDateString('en-GB'));
    const time = asciiSafe(d.time || new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
    const is58 = paperWidth === 58;
    const width = is58 ? 32 : 48;

    // ── Header ───────────────────────────────────────────────────────────────
    p.alignCenter();
    if (d.hotelName) {
        p.setTextDoubleHeight();
        p.bold(true);
        p.println(asciiSafe(d.hotelName));
        p.setTextNormal();
        p.bold(false);
    }
    if (d.hotelAddress) p.println(asciiSafe(d.hotelAddress));
    if (d.hotelPhone) p.println(`Tel: ${asciiSafe(d.hotelPhone)}`);
    if (d.panVat) p.println(asciiSafe(d.panVat));
    p.drawLine();
    p.bold(true);
    p.println(asciiSafe(d.title || 'TAX INVOICE'));
    if (d.reprint) printCopyMark(p, Number(d.reprintNumber ?? 0));
    p.bold(false);
    p.drawLine();

    // ── Invoice number + date ────────────────────────────────────────────────
    p.alignLeft();
    p.bold(true);
    p.println(`Invoice: ${d.invoiceNumber || 'N/A'}`);
    p.bold(false);
    printIssueDetails(p, d, date, time);
    if (d.customerName) p.println(`Customer: ${asciiSafe(d.customerName)}`);
    if (d.guestAddress) p.println(asciiSafe(d.guestAddress));
    if (d.guestPan) p.println(`Buyer PAN: ${asciiSafe(d.guestPan)}`);

    // ── Room / stay info ─────────────────────────────────────────────────────
    if (d.roomNumber || d.roomType) {
        p.newLine();
        p.setTextDoubleHeight();
        p.bold(true);
        if (d.roomNumber && d.roomType) {
            p.println(`ROOM ${d.roomNumber}  ${d.roomType}`);
        } else if (d.roomNumber) {
            p.println(`ROOM ${d.roomNumber}`);
        } else {
            p.println(String(d.roomType));
        }
        p.setTextNormal();
        p.bold(false);
    }
    if (d.checkIn || d.checkOut) {
        p.println(`Check-in: ${d.checkIn || 'N/A'}  Check-out: ${d.checkOut || 'N/A'}`);
    }
    p.drawLine();

    // ── Line items table ─────────────────────────────────────────────────────
    const items = Array.isArray(d.lineItems) ? d.lineItems : [];
    printItemRow(p, width, 'Description', 'Qty', 'Amount', true);
    p.drawLine();
    // Same grouping as the PDF: room and dining first, then other charges,
    // so the subtotals below can be traced back to the lines.
    const stayItems = items.filter((it) => it.group !== 'OTHER');
    const otherItems = items.filter((it) => it.group === 'OTHER');
    const grouped = stayItems.length > 0 && otherItems.length > 0;
    let lineNumber = 0;
    const printLine = (it) => {
        const qty = it.quantity != null ? it.quantity : 1;
        const amt = it.amount != null ? it.amount : Number(it.rate || 0) * Number(qty);
        printItemRow(p, width, `${++lineNumber}. ${it.description || ''}`, qty, money(amt));
        if (it.rate != null) p.println(`  Rate: ${money(it.rate, cur)}`);
        if (it.taxCategory === 'OUT_OF_SCOPE') p.println('  No VAT');
    };
    const printGroup = (title, list) => {
        p.bold(true);
        p.println(title);
        p.bold(false);
        list.forEach(printLine);
    };
    if (grouped) {
        printGroup('Room and dining', stayItems);
        p.newLine();
        printGroup('Other charges', otherItems);
    } else {
        items.forEach(printLine);
    }
    p.drawLine();

    // ── Money breakdown ──────────────────────────────────────────────────────
    const row = (label, val) => p.leftRight(label, val);
    const exVat = d.exVat != null ? d.exVat : d.subtotal;
    if (exVat != null) row(d.extraCharges ? 'Room & dining ex-VAT' : 'Sub total ex-VAT', money(exVat, cur));
    if (d.extraCharges) row('Other charges', money(d.extraCharges, cur));
    if (d.discount) row('Discount', `-${money(d.discount, cur)}`);
    if (d.serviceCharge) row('Service charge (old)', money(d.serviceCharge, cur));
    // Nepal POS style - a tax line shows only when it applies (non-zero).
    printTaxBases(d, row, cur);
    if (d.vat) row(`VAT${d.vatRate ? ` ${d.vatRate}` : ''}`, money(d.vat, cur));
    if (d.tourismTax) row('Tourism tax', money(d.tourismTax, cur));
    if (d.luxuryFee) row(`Luxury fee${d.luxuryFeeRate ? ` ${d.luxuryFeeRate}` : ''}`, money(d.luxuryFee, cur));

    // ── TOTAL ────────────────────────────────────────────────────────────────
    p.println('='.repeat(width));
    p.setTextDoubleHeight();
    p.bold(true);
    p.leftRight(d.vat ? 'TOTAL (VAT INCL.)' : 'TOTAL', money(d.grandTotal != null ? d.grandTotal : d.subtotal, cur));
    p.setTextNormal();
    p.bold(false);
    p.println('='.repeat(width));

    if (d.vat && Array.isArray(d.vatSources) && d.vatSources.length) {
        p.println('VAT included in total');
        for (const source of d.vatSources) row(source.label, money(source.amount, cur));
        p.println('-'.repeat(width));
    }

    // ── Payment status + balance ─────────────────────────────────────────────
    if (d.paid != null && Number(d.paid) > 0) row('Paid', money(d.paid, cur));
    if (d.balance != null && Number(d.balance) > 0) {
        p.setTextDoubleHeight();
        p.bold(true);
        p.leftRight('BALANCE DUE', money(d.balance, cur));
        p.setTextNormal();
        p.bold(false);
    }
    p.alignLeft();
    if (d.paymentStatus) { p.bold(true); p.println(`Payment: ${words(d.paymentStatus, STATUS_WORDS)}`); p.bold(false); }
    if (d.paymentMethod) p.println(`Mode: ${String(d.paymentMethod).split(',').map(method => words(method, METHOD_WORDS)).join(', ')}`);

    // ── QR code ──────────────────────────────────────────────────────────────
    if (d.qr && d.qr.qrMessage) {
        p.drawLine();
        p.alignCenter();
        p.newLine();
        p.bold(true);
        p.println(d.qr.label || 'Scan to pay');
        p.bold(false);
        p.newLine();
        try {
            p.printQR(d.qr.qrMessage, { cellSize: is58 ? 4 : 6, correction: 'M', model: 2 });
        } catch (e) {
            p.println(asciiSafe(d.qr.qrMessage));
        }
        if (d.qr.prn) p.println(`Ref: ${d.qr.prn}`);
        if (d.qr.type === 'dynamic') p.println('Valid for 30 minutes');
        p.newLine();
        p.setTextDoubleHeight();
        p.println(`Amount: ${money(d.qr.amount, cur)}`);
        p.setTextNormal();
        p.newLine();
        p.alignLeft();
    }

    // ── Footer ───────────────────────────────────────────────────────────────
    p.alignCenter();
    p.newLine();
    p.println(d.footer || 'Thank you for staying with us!');
    if (d.fiscalNote) p.println(String(d.fiscalNote));
    if (d.printedBy) p.println(`Printed by: ${d.printedBy}`);
    p.newLine();
    p.println('Powered by Nivas');
    p.cut();
}

async function printFolioInvoice(ip, port, payload, paperWidth, onStart) {
    const p = newPrinter(ip, port, paperWidth);
    buildFolioInvoice(p, payload, paperWidth);
    await flush(p, ip, port, onStart);
}

/**
 * Guest room access PIN. Compact single-slip ticket printed at check-in so
 * the guest leaves the desk with the door code in hand.
 *
 * Visual hierarchy (most → least important):
 *   Hotel name     = bold (branding)
 *   ROOM ACCESS    = double height + bold (banner)
 *   Room {number}  = QUAD AREA + bold (very large - the room identity)
 *   PIN: {code}    = double height + bold (the thing they must remember)
 *   Stay details   = normal (check-in/out + guest name)
 *   Everything else = normal
 */
function buildGuestPin(p, payload, paperWidth) {
    resetPrinter(p);
    const d = payload || {};
    const width = paperWidth === 58 ? 32 : 48;

    // ── Header: hotel name + ROOM ACCESS banner ──────────────────────────────
    p.alignCenter();
    if (d.hotelName) { p.bold(true); printText(p, d.hotelName); p.bold(false); }
    p.drawLine();
    p.setTextDoubleHeight();
    p.bold(true);
    p.println('ROOM ACCESS');
    p.setTextNormal();
    p.bold(false);
    p.drawLine();

    // ── Room number - QUAD AREA + bold (very large, centered) ────────────────
    p.setTextQuadArea();
    p.bold(true);
    printText(p, `Room ${d.roomNumber || ''}`);
    p.setTextNormal();
    p.bold(false);
    p.drawLine();

    // ── PIN - double height + bold (centered) ────────────────────────────────
    p.setTextDoubleHeight();
    p.bold(true);
    p.println(`PIN: ${d.pin || ''}`);
    p.setTextNormal();
    p.bold(false);
    p.drawLine();

    // ── Stay details (left-aligned, normal) ──────────────────────────────────
    p.alignLeft();
    if (d.guestName) printText(p, `Guest: ${d.guestName}`);
    if (d.customerReference) printText(p, `Customer: ${d.customerReference}`);
    if (d.bookingReference) p.println(`Booking: ${d.bookingReference}`);
    if (d.checkIn) p.println(`Check-in: ${d.checkIn}`);
    if (d.checkOut) p.println(`Check-out: ${d.checkOut}`);
    p.drawLine();

    // ── Footer ───────────────────────────────────────────────────────────────
    p.alignCenter();
    p.println('Powered by Nivas');
    p.cut();
}

async function printGuestPin(ip, port, payload, paperWidth, onStart) {
    const p = newPrinter(ip, port, paperWidth);
    buildGuestPin(p, payload, paperWidth);
    await flush(p, ip, port, onStart);
}

function buildTest(p, name, ip, port) {
    resetPrinter(p);
    p.alignCenter();
    p.bold(true);
    p.setTextDoubleHeight();
    p.println('NIVAS');
    p.setTextNormal();
    p.println('PRINT BRIDGE');
    p.bold(false);
    p.drawLine();
    p.alignLeft();
    printText(p, `Printer: ${name || 'Unknown'}`);
    p.println(`Target : ${ip}:${port || 9100}`);
    p.println(`Time   : ${new Date().toLocaleString('en-GB')}`);
    p.drawLine();
    p.alignCenter();
    p.println('If you can read this,');
    p.println('printing works.');
    p.newLine();
    p.println('Powered by Nivas');
    p.cut();
}

async function printTest(ip, port, name, paperWidth) {
    const p = newPrinter(ip, port, paperWidth);
    buildTest(p, name, ip, port);
    await flush(p, ip, port);
}

/**
 * EV charging receipt. Compact, meter-first: the driver should immediately
 * see their vehicle, the energy delivered (kWh or battery %) with start and
 * end readings, the rate applied, and what they were billed or paid.
 *
 * Visual hierarchy (most → least important):
 *   VEHICLE NUMBER = double height + bold (the anchor reference)
 *   TOTAL          = double height + bold, framed
 *   Receipt no     = bold (settlement reference)
 *   Meter readings + session times = label/value rows
 *   Everything else = normal
 */
function buildEvReceipt(p, payload, paperWidth) {
    const d = payload || {};
    if (printSlip(p, d, paperWidth)) return;
    resetPrinter(p);
    const cur = d.currency ? `${asciiSafe(d.currency)} ` : '';
    const width = paperWidth === 58 ? 32 : 48;

    // ── Header: hotel identity ───────────────────────────────────────────────
    p.alignCenter();
    if (d.hotelName) {
        p.setTextDoubleHeight();
        p.bold(true);
        p.println(asciiSafe(d.hotelName));
        p.setTextNormal();
        p.bold(false);
    }
    if (d.hotelAddress) p.println(asciiSafe(d.hotelAddress));
    if (d.hotelPhone) p.println(`Tel: ${asciiSafe(d.hotelPhone)}`);
    if (d.panVat) p.println(asciiSafe(d.panVat));
    p.drawLine();
    p.bold(true);
    p.println(asciiSafe(d.title || 'EV CHARGING RECEIPT'));
    if (d.reprint) printCopyMark(p, Number(d.reprintNumber ?? 0));
    p.bold(false);
    p.drawLine();

    // ── Receipt identity ─────────────────────────────────────────────────────
    p.alignLeft();
    p.bold(true);
    p.println(`Receipt: ${d.invoiceNumber || d.receiptNumber || 'N/A'}`);
    p.bold(false);
    printIssueDetails(p, d, d.date || '-', d.time || '-');
    if (d.staffName) p.println(`Served by: ${d.staffName}`);
    if (d.customerName) p.println(`Customer: ${d.customerName}`);
    if (d.roomNumber) p.println(`Room: ${d.roomNumber}`);
    p.drawLine();

    // ── VEHICLE - double height + bold (what the driver looks for) ───────────
    p.setTextDoubleHeight();
    p.bold(true);
    if (d.vehicleNumber) {
        p.println(`VEHICLE ${d.vehicleNumber}`);
    } else {
        p.println(`VEHICLE ${d.vehicleType || 'EV'}`);
    }
    p.setTextNormal();
    p.bold(false);
    if (d.vehicleType && d.vehicleNumber) p.println(`Type: ${d.vehicleType}`);
    if (d.unitName) p.println(`Charger: ${d.unitName}`);
    p.drawLine();

    // ── Session timeline (compact two-column label/value rows) ───────────────
    const row = (label, val) => p.leftRight(label, val);
    if (d.startedDate) row('Start', `${d.startedDate} ${d.startedTime || ''}`.trim());
    if (d.endedDate) row('End', `${d.endedDate} ${d.endedTime || ''}`.trim());
    if (d.durationMinutes != null) {
        const mins = Number(d.durationMinutes) || 0;
        row('Duration', mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`);
    }

    // ── Meter readings: start -> end -> delivered ────────────────────────────
    const num = (v) => Number(v);
    if (d.startKwh != null || d.endKwh != null) {
        p.drawLine();
        if (d.startKwh != null) row('Meter start', `${num(d.startKwh).toFixed(2)} kWh`);
        if (d.endKwh != null) row('Meter end', `${num(d.endKwh).toFixed(2)} kWh`);
        if (d.kwhDelivered != null) { p.bold(true); row('Delivered', `${num(d.kwhDelivered).toFixed(2)} kWh`); p.bold(false); }
    } else if (d.startPercent != null || d.endPercent != null) {
        p.drawLine();
        if (d.startPercent != null) row('Battery start', `${num(d.startPercent)}%`);
        if (d.endPercent != null) row('Battery end', `${num(d.endPercent)}%`);
        if (d.percentDelivered != null) { p.bold(true); row('Delivered', `${num(d.percentDelivered)}%`); p.bold(false); }
    }
    if (d.rate != null) row('Rate', `${cur}${Number(d.rate).toFixed(2)}/${d.rateUnit || 'unit'}`);
    if (d.notes) {
        const noteLines = wrapText(`Note: ${d.notes}`, width);
        for (const nl of noteLines) p.println(nl);
    }
    p.drawLine();

    // ── Money breakdown (VAT-inclusive: ex-VAT base + VAT) ──────────────────
    const exVat = d.exVat != null ? d.exVat : d.subtotal;
    if (exVat != null) row('Ex-VAT', money(exVat, cur));
    if (d.vat) {
        // vatRate is a fraction (0.13) in EV payloads; tolerate a percent (13).
        const vatRate = Number(d.vatRate);
        const vatPct = Number.isFinite(vatRate) && vatRate > 0 ? (vatRate <= 1 ? vatRate * 100 : vatRate).toFixed(0) : '';
        row(`VAT${vatPct ? ` (${vatPct}%)` : ''}`, money(d.vat, cur));
    }

    // ── TOTAL - double height + bold, framed ─────────────────────────────────
    p.println('='.repeat(width));
    p.setTextDoubleHeight();
    p.bold(true);
    p.leftRight(d.vat ? 'TOTAL (VAT INCL.)' : 'TOTAL', money(d.grandTotal != null ? d.grandTotal : (d.subtotal || 0), cur));
    p.setTextNormal();
    p.bold(false);
    p.println('='.repeat(width));

    // ── Settlement ───────────────────────────────────────────────────────────
    p.alignLeft();
    p.bold(true);
    if (d.balance > 0 && !d.isBilledToRoom) {
        p.leftRight('Paid', money(d.paid || 0, cur));
        p.leftRight('Balance due', money(d.balance, cur));
    }
    if (d.isBilledToRoom) {
        p.println(d.roomNumber ? `Charged to Room ${asciiSafe(d.roomNumber)} bill` : 'Charged to room bill');
    } else if (d.paymentStatus) {
        p.println(`${words(d.paymentStatus, STATUS_WORDS)}${d.paymentMethod ? `, ${words(d.paymentMethod, METHOD_WORDS).toLowerCase()}` : ''}`);
    }
    p.bold(false);

    // ── Footer ───────────────────────────────────────────────────────────────
    p.alignCenter();
    p.newLine();
    p.println(asciiSafe(d.footer || 'Thank you for charging with us!'));
    if (d.printedBy) p.println(`Printed by: ${asciiSafe(d.printedBy)}`);
    p.newLine();
    p.println('Powered by Nivas');
    p.cut();
}

async function printEvReceipt(ip, port, payload, paperWidth, onStart) {
    const p = newPrinter(ip, port, paperWidth);
    buildEvReceipt(p, payload, paperWidth);
    await flush(p, ip, port, onStart);
}

module.exports = { words, asciiSafe, STATUS_WORDS, METHOD_WORDS, printKot, printInvoice, printFolioInvoice, printTest, printGuestPin, printEvReceipt, buildKot, buildInvoice, buildFolioInvoice, buildGuestPin, buildTest, buildEvReceipt };
