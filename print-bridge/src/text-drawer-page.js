'use strict';
/* global wrapLine, layoutPair */

// Runs inside the hidden window that text-drawer.js opens. Turns receipt text
// into black dots at the printer's own size: 12 dots per column.

const COLUMN = 12;
const ABOVE = 27;       // room above and below the letters; a row grows when
const BELOW = 9;        // its marks reach further, so nothing is cut
const DARK = 190;       // a dot this dark or darker prints; keeps thin strokes
const NEPALI_FONT = '24px "Nirmala UI", "Kohinoor Devanagari", "Noto Sans Devanagari", Mangal, sans-serif';
const PLAIN_FONT = '21px Consolas, Menlo, "DejaVu Sans Mono", "Courier New", monospace';
const PLAIN_STRETCH = 1.2; // printer letters are taller than a screen font's

const pen = document.createElement('canvas').getContext('2d', { willReadFrequently: true });

// Letters the printer has keep its column grid, so digits line up with the
// plain rows above and below. Everything else takes the width it needs.
const runsOf = (text) => text.match(/[\x20-\x7E]+|[^\x20-\x7E]+/g) || [];
const isPlain = (run) => run.charCodeAt(0) < 0x7F;

function useFont(run, bold) {
    pen.font = `${bold ? 'bold ' : ''}${isPlain(run) ? PLAIN_FONT : NEPALI_FONT}`;
}

// Nepali marks can reach past the width a font reports, so measure the ink.
function inkOf(run, bold) {
    useFont(run, bold);
    const ink = pen.measureText(run);
    const before = Math.max(0, Math.ceil(ink.actualBoundingBoxLeft));
    return {
        before,
        width: before + Math.ceil(Math.max(ink.width, ink.actualBoundingBoxRight)),
        above: Math.ceil(ink.actualBoundingBoxAscent),
        below: Math.ceil(ink.actualBoundingBoxDescent),
    };
}

function widthOf(text, bold) {
    return runsOf(text).reduce((sum, run) => sum + (isPlain(run) ? run.length * COLUMN : inkOf(run, bold).width), 0);
}

function rowSpan(boxes, bold) {
    const marks = boxes.flatMap((box) => runsOf(box.text)).filter((run) => !isPlain(run)).map((run) => inkOf(run, bold));
    return {
        above: Math.max(ABOVE, ...marks.map((ink) => ink.above)),
        below: Math.max(BELOW, ...marks.map((ink) => ink.below)),
    };
}

function drawRuns(text, bold) {
    let x = 0;
    for (const run of runsOf(text)) {
        if (isPlain(run)) {
            useFont(run, bold);
            pen.save();
            pen.scale(1, PLAIN_STRETCH);
            for (const letter of run) {
                pen.fillText(letter, x + (COLUMN - pen.measureText(letter).width) / 2, 0);
                x += COLUMN;
            }
            pen.restore();
        } else {
            const ink = inkOf(run, bold);
            pen.fillText(run, x + ink.before, 0);
            x += ink.width;
        }
    }
}

// One piece of text inside its box. Text wider than the box is narrowed to fit.
function drawBox({ text, x, width, align }, y, bold) {
    const natural = widthOf(text, bold);
    const squeeze = Math.min(1, width / natural);
    const free = width - natural * squeeze;
    let lead = 0;
    if (align === 'right') lead = free;
    if (align === 'center') lead = isPlain(text) && runsOf(text).length === 1 ? Math.floor(free / 2 / COLUMN) * COLUMN : Math.floor(free / 2);
    pen.save();
    pen.translate(x + lead, y);
    pen.scale(squeeze, 1);
    drawRuns(text, bold);
    pen.restore();
}

function rowsOf({ cells, label, value, align, bold }, width) {
    if (cells) {
        let x = 0;
        return [cells.map((cell) => {
            const box = { text: cell.text, x, width: cell.width * COLUMN, align: cell.align };
            x += box.width;
            return box;
        })];
    }
    const measure = (text) => widthOf(text, bold);
    if (value == null) return wrapLine(label, width, measure).map((text) => [{ text, x: 0, width, align }]);
    return layoutPair(label, value, width, COLUMN, measure)
        .map(([left, right]) => [{ text: left, x: 0, width }, { text: right, x: 0, width, align: 'right' }]);
}

// spec: { dots, bold, invert, tall, wide } and either { cells } for one line
// in columns, or { label, value, align } for text that wraps.
// Returns one bit per dot, packed eight to a byte, and the same dots as a PNG.
// eslint-disable-next-line no-unused-vars
function drawText(spec) {
    const across = spec.wide ? 2 : 1;
    const down = spec.tall ? 2 : 1;
    const rows = rowsOf(spec, spec.dots / across).map((boxes) => ({ boxes, ...rowSpan(boxes, spec.bold) }));
    const { canvas } = pen;
    canvas.width = spec.dots;
    canvas.height = rows.reduce((sum, row) => sum + row.above + row.below, 0) * down;
    pen.fillStyle = spec.invert ? '#000' : '#fff';
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.fillStyle = spec.invert ? '#fff' : '#000';
    pen.scale(across, down);
    let top = 0;
    for (const { boxes, above, below } of rows) {
        for (const box of boxes) if (box.text) drawBox(box, top + above, spec.bold);
        top += above + below;
    }

    const image = pen.getImageData(0, 0, canvas.width, canvas.height);
    const bits = new Uint8Array((canvas.width / 8) * canvas.height);
    for (let dot = 0; dot < image.data.length / 4; dot += 1) {
        const black = image.data[dot * 4] <= DARK;
        if (black) bits[dot >> 3] |= 0x80 >> (dot & 7);
        image.data.fill(black ? 0 : 255, dot * 4, dot * 4 + 3);
    }
    pen.putImageData(image, 0, 0);
    let packed = '';
    for (const byte of bits) packed += String.fromCharCode(byte);
    return { width: canvas.width, height: canvas.height, bits: btoa(packed), src: canvas.toDataURL('image/png') };
}
