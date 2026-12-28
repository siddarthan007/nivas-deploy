'use strict';

// VirtualPrinter - the on-screen preview of a ticket. It is the same printer
// object the real tickets are drawn on (StyledPrinter), so wrapping, padding
// and tables come from the code that feeds the paper. Only the last step
// differs: lines are kept and turned into HTML instead of bytes.
//
//   - The paper is as wide as the printer has columns, in `ch` units.
//   - Double height is scaleY(2). Double width and height is scale(2) on a line
//     half as wide, because only half the characters fit.
//   - Text wider than the paper runs on to the next line, as it does in print.
//   - A line printed as a picture shows the very dots the printer gets.
//   - QR codes are real, rendered by the qrcode package.

const QRCode = require('qrcode');
const { StyledPrinter } = require('./receipt-printer');

const LINE_PX = 17;
const TEXT_CSS = `white-space:pre;font-family:'Courier New',monospace;font-size:13px;line-height:${LINE_PX}px;`;
const SIZE_CSS = {
    tall: 'transform:scaleY(2);transform-origin:left top;',
    large: 'width:50%;transform:scale(2);transform-origin:left top;',
};

function escapeHtml(s) {
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

class VirtualPrinter extends StyledPrinter {
    constructor(paperWidth) {
        super(paperWidth);
        this.lines = [];
        this.waiting = [];  // text on the current line, in pieces of one style
        this.drawing = [];  // pictures and QR codes that are not ready yet
    }

    // Everything the printer library prints arrives here: text, spaces and line
    // feeds. Style commands (ESC, GS) are skipped, this.style already has them.
    append(piece) {
        const text = String(piece);
        if (text[0] === '\x1B' || text[0] === '\x1D') return;
        text.split('\n').forEach((part, i) => {
            if (i > 0) this.feed();
            if (part) this.hold(part);
        });
    }

    hold(text) {
        const { bold, invert } = this.style;
        const last = this.waiting[this.waiting.length - 1];
        if (last && last.bold === bold && last.invert === invert) last.text += text;
        else this.waiting.push({ text, bold, invert });
    }

    // One line feed. With no text waiting, the paper just moves on by a line.
    feed() {
        const { align, size } = this.style;
        const columns = size === 'large' ? this.width / 2 : this.width;
        let pieces = [];
        let room = columns;
        const endRow = () => {
            this.lines.push({ type: 'text', pieces, align, size });
            pieces = [];
            room = columns;
        };
        for (const piece of this.waiting) {
            let { text } = piece;
            while (text.length > room) {
                pieces.push({ ...piece, text: text.slice(0, room) });
                text = text.slice(room);
                endRow();
            }
            pieces.push({ ...piece, text });
            room -= text.length;
        }
        endRow();
        this.waiting = [];
    }

    // Commands that are not text print what is waiting, and nothing more.
    finishLine() { if (this.waiting.length) this.feed(); }

    cut() {
        this.finishLine();
        this.lines.push({ type: 'cut' });
    }

    printQR(data, opts) {
        this.finishLine();
        const code = { type: 'qr', data: String(data || ''), cellSize: opts?.cellSize || 6, dataUri: null };
        this.lines.push(code);
        this.drawing.push(
            QRCode.toDataURL(code.data, { errorCorrectionLevel: opts?.correction || 'M', margin: 1, width: code.cellSize * 40 })
                .then((uri) => { code.dataUri = uri; }, () => {}),
        );
    }

    // A line printed as a picture (native-text.js). When it cannot be drawn the
    // paper gets the plain line, so the preview does too.
    image(ready, drawPlain) {
        const { lines } = this;
        this.lines = [];
        drawPlain();
        const picture = { type: 'image', src: null, plain: this.lines };
        this.lines = lines;
        this.lines.push(picture);
        this.drawing.push(ready.then((image) => { picture.src = image && image.src; }));
    }

    /** The finished preview, once every picture and QR code is ready. */
    async render() {
        await Promise.all(this.drawing);
        return this.toHtml();
    }

    toHtml() {
        this.finishLine();
        // Container: width in ch units = exact character count.
        // overflow:hidden clips any sub-pixel rounding artifacts (kept - it
        // protects the column grid). box-sizing:content-box keeps the 8px
        // horizontal padding OUTSIDE the fixed `ch` width so the column grid
        // stays exact; without it, padding ate into the text width and squished
        // right-aligned totals. Bottom margin 24px (was 16px) gives the drop
        // shadow room so the last line + its shadow aren't clipped by a tight
        // wrapper. flex-shrink:0 prevents the parent flex from compressing the
        // slip on narrow viewports - the page scrolls horizontally instead.
        return `<div style="width:${this.width}ch;margin:16px auto 24px;background:#fffdf7;color:#111;${TEXT_CSS}white-space:normal;padding:16px 8px 12px;box-sizing:content-box;flex-shrink:0;overflow:hidden;box-shadow:0 3px 14px rgba(0,0,0,0.22),0 0 0 1px rgba(0,0,0,0.05);-webkit-font-smoothing:none;font-smooth:never;text-rendering:geometricPrecision;">${this.lines.map((line) => this._renderLine(line)).join('')}</div>`;
    }

    _renderLine(line) {
        switch (line.type) {
            case 'cut':
                return `<div style="border-top:2px dashed #555;margin:6px 0 2px;position:relative;">
                    <span style="position:absolute;right:0;top:-10px;font-size:10px;color:#999;background:#fff;padding:0 4px;letter-spacing:0.5px;">CUT</span>
                </div>`;

            case 'text': {
                if (!line.pieces.length) return `<div style="${TEXT_CSS}">&nbsp;</div>`;
                const html = line.pieces.map(({ text, bold, invert }) => {
                    const style = `${bold ? 'font-weight:bold;' : ''}${invert ? 'background:#000;color:#fff;' : ''}`;
                    return style ? `<span style="${style}">${escapeHtml(text)}</span>` : escapeHtml(text);
                }).join('');
                const row = `<div style="${TEXT_CSS}text-align:${line.align};${SIZE_CSS[line.size] || ''}">${html}</div>`;
                // Scaling does not move the lines below, so hold the space open.
                return SIZE_CSS[line.size] ? `<div style="height:${LINE_PX * 2}px;">${row}</div>` : row;
            }

            case 'image':
                if (!line.src) return line.plain.map((plain) => this._renderLine(plain)).join('');
                return `<img src="${escapeHtml(line.src)}" alt="" style="display:block;width:100%;mix-blend-mode:multiply;">`;

            case 'qr': {
                const size = line.cellSize * 20;
                if (line.dataUri) {
                    return `<div style="text-align:center;margin:8px 0;"><img src="${line.dataUri}" style="image-rendering:pixelated;width:${size}px;height:${size}px;" /></div>`;
                }
                return `<div style="text-align:center;margin:8px 0;">
                    <div style="display:inline-block;width:${size}px;height:${size}px;border:2px solid #333;background:#f9f9f9;line-height:${size}px;color:#999;font-size:11px;">QR: ${escapeHtml(line.data.slice(0, 30))}&hellip;</div>
                </div>`;
            }

            default:
                return '';
        }
    }
}

/**
 * Render a print job's payload to HTML using the same build functions
 * from render.js, but with a VirtualPrinter instead of a real thermal printer.
 * Returns a Promise because QR generation is async.
 */
async function renderJobToHtml(job) {
    const { type, payload, paperWidth, ip, port } = job;
    const pw = paperWidth || 80;
    const vp = new VirtualPrinter(pw);

    const { buildKot, buildInvoice, buildFolioInvoice, buildGuestPin, buildTest, buildEvReceipt } = require('./render');

    if (type === 'KOT') {
        buildKot(vp, payload, pw);
    } else if (type === 'INVOICE') {
        buildInvoice(vp, payload, pw);
    } else if (type === 'FOLIO_INVOICE') {
        buildFolioInvoice(vp, payload, pw);
    } else if (type === 'GUEST_PIN') {
        buildGuestPin(vp, payload, pw);
    } else if (type === 'EV_RECEIPT') {
        buildEvReceipt(vp, payload, pw);
    } else if (type === 'TEST') {
        buildTest(vp, payload?.printerName || 'Test', ip, port);
    } else {
        vp.println(`Unknown job type: ${type}`);
    }

    return vp.render();
}

module.exports = { VirtualPrinter, renderJobToHtml };
