'use strict';

// What this computer knows about each job, on disk, so that a crash, a power cut or
// a restart never prints a slip twice without saying so and never loses one.
//   dedup.json   jobs that came out. They are never printed again.
//   begun.json   jobs that may be on paper in part: the paper ran out, the printer
//                was unplugged, or this computer stopped while it was printing.
//                They print again, marked as a copy.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { writePrivateFileAtomic } = require('./secure-store');

const KEEP_MS = 24 * 60 * 60 * 1000;
const MOST_ENTRIES = 5000;

function folder() {
    if (process.env.NIVAS_DEBUG_DIR) return process.env.NIVAS_DEBUG_DIR;
    if (process.env.APPDATA && process.platform === 'win32') return path.join(process.env.APPDATA, 'nivas-print-bridge');
    return path.join(os.homedir(), '.nivas-print-bridge');
}
const fileOf = (name) => path.join(folder(), name);

function read(name) {
    try {
        const raw = JSON.parse(fs.readFileSync(fileOf(name), 'utf8'));
        if (Array.isArray(raw)) return new Map(raw.map(([id, at]) => [id, at]));
    } catch { /* not there yet, or not readable */ }
    return new Map();
}

function write(name, map) {
    const cutoff = Date.now() - KEEP_MS;
    const entries = [...map].filter(([, at]) => at >= cutoff).sort((a, b) => b[1] - a[1]).slice(0, MOST_ENTRIES);
    // Printing must go on even when the disk is full.
    try { writePrivateFileAtomic(fileOf(name), JSON.stringify(entries)); } catch { /* best effort */ }
}

function openJournal() {
    const printed = read('dedup.json');
    const begun = read('begun.json');
    const save = () => { write('dedup.json', printed); write('begun.json', begun); };
    return {
        isPrinted: (id) => printed.has(id),
        isBegun: (id) => begun.has(id),
        /** From here on there may be ink on the paper. Written before the first byte goes out. */
        begin(id) { begun.set(id, Date.now()); write('begun.json', begun); },
        /** Nothing came out. */
        forget(id) { if (begun.delete(id)) write('begun.json', begun); },
        finish(id) {
            // Printed first: a stop between the two files must not print it again.
            printed.set(id, Date.now());
            write('dedup.json', printed);
            if (begun.delete(id)) write('begun.json', begun);
        },
        prune() {
            const cutoff = Date.now() - KEEP_MS;
            let changed = false;
            for (const map of [printed, begun]) for (const [id, at] of map) if (at < cutoff) { map.delete(id); changed = true; }
            if (changed) save();
        },
        save,
    };
}

module.exports = {
    openJournal,
    getDedupFile: () => fileOf('dedup.json'),
    loadDedup: () => read('dedup.json'),
    writeDedup: (map) => write('dedup.json', map),
};
