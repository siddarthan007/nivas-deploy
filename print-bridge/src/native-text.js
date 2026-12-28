'use strict';

// Prints text in any script. The printer's own letters cover printable ASCII.
// A line with anything else (Nepali names, accents) is drawn as a picture at
// the printer's own size, by the hidden window in text-drawer.js.

const { layoutPair } = require('./line-layout');

const DOTS_PER_COLUMN = 12;
const LOG_EVERY_MS = 60_000;

let drawer = null;
let log = () => {};
let loggedAt = 0;

// main.js supplies the drawing window. Without one, lines print as plain text.
function setDrawer(draw, logger) {
    drawer = draw;
    loggedAt = 0;
    if (logger) log = logger;
}

// Typographic punctuation the printer has a plain version of.
function plainMarks(text) {
    return String(text == null ? '' : text)
        .replace(/[\u2018\u2019\u2032]/g, "'")
        .replace(/[\u201C\u201D\u2033]/g, '"')
        .replace(/[\u2013\u2014\u2212]/g, '-')
        .replace(/\u2026/g, '...')
        .replace(/\u00D7/g, 'x')
        .replace(/[\u00B7\u2022]/g, '-')
        .replace(/\u20B9/g, 'Rs.')
        .replace(/\u00A0/g, ' ');
}

// ASCII only, for places that cannot take a picture: the rest becomes "?".
const asciiSafe = (text) => plainMarks(text).replace(/[^\x20-\x7E]/g, '?');

const clean = (text) => plainMarks(text)
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/[\p{Cc}\u200B\uFEFF]/gu, '')
    .normalize('NFC');

// True when the printer's own letters are enough for this text.
const isPlain = (text) => /^[\x20-\x7E]*$/.test(clean(text));

const columnsOf = (p) => (p.style.size === 'large' ? Math.floor(p.width / 2) : p.width);

function pad(text, width, align) {
    const free = Math.max(0, width - text.length);
    if (align === 'right') return ' '.repeat(free) + text;
    if (align === 'center') return (' '.repeat(Math.floor(free / 2)) + text).padEnd(width);
    return text.padEnd(width);
}

// GS v 0: one bit per dot, eight dots to a byte.
function rasterCommand(width, height, dots) {
    const row = width / 8;
    if (dots.length !== row * height) throw new Error('the picture came back incomplete');
    return Buffer.concat([
        Buffer.from([0x1D, 0x76, 0x30, 0, row & 0xFF, row >> 8, height & 0xFF, height >> 8]),
        dots,
    ]);
}

// Resolves to the drawn line, or null: the printer object then uses the plain
// line instead, so a ticket is never held back by its lettering.
async function draw(spec) {
    try {
        if (!drawer) throw new Error('the drawing window is not running');
        const { width, height, bits, src } = await drawer(spec);
        return { src, height, escpos: rasterCommand(width, height, Buffer.from(bits, 'base64')) };
    } catch (err) {
        if (Date.now() - loggedAt > LOG_EVERY_MS) {
            loggedAt = Date.now();
            log(`Nepali text could not be drawn, so it prints as "?" for now: ${(err && err.message) || err}`);
        }
        return null;
    }
}

function printPicture(p, content, drawPlain) {
    const { align, bold, invert, size } = p.style;
    p.image(draw({
        dots: p.width * DOTS_PER_COLUMN, align, bold, invert,
        tall: size !== 'normal', wide: size === 'large', ...content,
    }), drawPlain);
}

/**
 * One line made of columns: [{ text, width, align?: 'center' | 'right' }], with
 * widths in whole printer columns and raw strings. Uses the bold, tall and
 * invert set on the printer. A drawn cell that is too wide is narrowed to its
 * column. An inverted line is a solid bar across the paper.
 */
function printCells(p, cells) {
    const { align, invert } = p.style;
    const row = (cells || []).map((cell) => ({ ...cell, text: clean(cell.text) }));
    const drawPlain = () => {
        const line = row.map((cell) => pad(asciiSafe(cell.text), cell.width, cell.align)).join('');
        // Trailing spaces only matter when the printer would centre or invert them.
        p.println(align === 'left' && !invert ? line.trimEnd() : line.padEnd(columnsOf(p)));
    };
    if (row.every((cell) => isPlain(cell.text))) drawPlain();
    else printPicture(p, { cells: row }, drawPlain);
}

/**
 * One line of text, wrapped at spaces, or a label with its value at the right
 * edge. Pass raw strings. Uses the alignment, bold, size and invert already set
 * on the printer, like println.
 */
function printText(p, label, value) {
    const left = clean(label);
    const right = value == null ? null : clean(value);
    const drawPlain = () => {
        if (right == null) {
            p.println(asciiSafe(left));
            return;
        }
        const columns = columnsOf(p);
        for (const [start, end] of layoutPair(asciiSafe(left), asciiSafe(right), columns, 1, (text) => text.length)) {
            printCells(p, [{ text: start, width: columns - end.length }, { text: end, width: end.length }]);
        }
    };
    if (isPlain(left) && isPlain(right)) drawPlain();
    else printPicture(p, { label: left, value: right }, drawPlain);
}

module.exports = { printText, printCells, asciiSafe, isPlain, setDrawer };
