'use strict';

// Where receipt text breaks. Plain text is measured in printer columns, text
// drawn as a picture in printer dots; both go through here, so a line breaks by
// the same rule whichever way it reaches the paper.
// Loaded by the bridge (require) and by the drawing window (script tag).

const letters = new Intl.Segmenter('ne', { granularity: 'grapheme' });

// Breaks at the last space that fits, exactly like the printer library. A word
// longer than the line is split between letters, never inside one.
function wrapLine(text, width, measure) {
    const lines = [];
    let rest = text;
    while (measure(rest) > width) {
        let end = 0;
        for (const { segment } of letters.segment(rest)) {
            if (end > 0 && measure(rest.slice(0, end + segment.length)) > width) break;
            end += segment.length;
        }
        const space = rest.slice(0, end).lastIndexOf(' ');
        lines.push(rest.slice(0, space > 0 ? space : end));
        rest = rest.slice(space > 0 ? space + 1 : end);
    }
    if (rest || lines.length === 0) lines.push(rest);
    return lines;
}

// Rows of [label, value]. The value stays whole: beside the end of the label
// when `gap` is free between them, otherwise on a row of its own.
function layoutPair(label, value, width, gap, measure) {
    const rows = wrapLine(label, width, measure).map((line) => [line, '']);
    const last = rows[rows.length - 1];
    const taken = last[0] ? measure(last[0]) + gap : 0;
    if (taken + measure(value) <= width) last[1] = value;
    else rows.push(...wrapLine(value, width, measure).map((line) => ['', line]));
    return rows;
}

if (typeof module !== 'undefined') module.exports = { wrapLine, layoutPair };
