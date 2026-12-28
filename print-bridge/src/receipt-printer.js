'use strict';

// The printer object every ticket is drawn on. On top of node-thermal-printer
// it knows the style currently set, and it can hold a place in the ticket for a
// line that is still being drawn as a picture (native-text.js).

const { printer: ThermalPrinter, types: PrinterTypes } = require('node-thermal-printer');
const { sendTicket } = require('./printer-link');

const FEED_DOTS = 30;           // one line of plain text
const MS_PER_DOT = 1.4;         // a slow printer, about 90 mm of paper a second
const LONGEST_PRINT_MS = 5000;

class StyledPrinter extends ThermalPrinter {
    constructor(paperWidth, options) {
        // Characters per line: 48 on 80 mm paper, 32 on 58 mm.
        super({ type: PrinterTypes.EPSON, width: paperWidth === 58 ? 32 : 48, ...options });
        this.resetStyle();
    }

    get width() { return this.getWidth(); }

    resetStyle() { this.style = { align: 'left', bold: false, invert: false, size: 'normal' }; }
    // The size command also switches bold off, so set the size first.
    setSize(size) { Object.assign(this.style, { size, bold: false }); }

    initHardware() { super.initHardware(); this.resetStyle(); }
    alignLeft() { super.alignLeft(); this.style.align = 'left'; }
    alignCenter() { super.alignCenter(); this.style.align = 'center'; }
    alignRight() { super.alignRight(); this.style.align = 'right'; }
    bold(on) { super.bold(on); this.style.bold = !!on; }
    invert(on) { super.invert(on); this.style.invert = !!on; }
    setTextNormal() { super.setTextNormal(); this.setSize('normal'); }
    setTextDoubleHeight() { super.setTextDoubleHeight(); this.setSize('tall'); }
    setTextQuadArea() { super.setTextQuadArea(); this.setSize('large'); }
}

class ReceiptPrinter extends StyledPrinter {
    constructor(ip, port, paperWidth) {
        super(paperWidth, { characterSet: 'PC437_USA', removeSpecialCharacters: false });
        this.address = { ip, port: port || 9100 };
        this.pictures = [];
    }

    // `ready` resolves to the drawn line, or to null when it could not be
    // drawn; the bytes of the plain line are kept for that case.
    image(ready, drawPlain) {
        const text = this.buffer;
        this.buffer = null;
        drawPlain();
        this.pictures.push({ at: text ? text.length : 0, ready, plain: this.buffer || Buffer.alloc(0) });
        this.buffer = text;
    }

    async execute(onStart) {
        const text = this.buffer || Buffer.alloc(0);
        const parts = [];
        let from = 0;
        let dots = text.filter((byte) => byte === 0x0A).length * FEED_DOTS;
        for (const { at, ready, plain } of this.pictures) {
            const picture = await ready;
            parts.push(text.subarray(from, at), picture ? picture.escpos : plain);
            dots += picture ? picture.height : FEED_DOTS;
            from = at;
        }
        parts.push(text.subarray(from));
        await sendTicket(this.address, Buffer.concat(parts), Math.min(LONGEST_PRINT_MS, 500 + dots * MS_PER_DOT), onStart);
    }
}

module.exports = { StyledPrinter, ReceiptPrinter };
