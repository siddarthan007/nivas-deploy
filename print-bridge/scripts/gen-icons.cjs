// Generates the bridge's tray + app icons as valid PNGs with no image deps.
// Draws a rounded "printer" glyph on a brand-blue tile. Deterministic output so
// the build never depends on a committed binary that might drift.
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

function crc32(buf) {
    let c = ~0;
    for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
    }
    return (~c) >>> 0;
}
function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'latin1');
    const body = Buffer.concat([typeBuf, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
}
function pngFromRGBA(rgba, w, h) {
    // Add the per-row filter byte (0 = none).
    const stride = w * 4;
    const raw = Buffer.alloc((stride + 1) * h);
    for (let y = 0; y < h; y++) {
        raw[y * (stride + 1)] = 0;
        rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8-bit RGBA
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** `alert` puts a red dot in the corner, for the tray while something keeps it from printing. */
function draw(size, alert = false) {
    const w = size, h = size;
    const px = Buffer.alloc(w * h * 4);
    const set = (x, y, r, g, b, a) => {
        if (x < 0 || y < 0 || x >= w || y >= h) return;
        const i = (y * w + x) * 4; px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
    };
    const s = size / 32; // design on a 32-grid
    const radius = 7 * s;
    // Supersample the same N as the app. Two seven-unit stems, quarter-
    // circle ends and a diagonal on a 32-unit grid.
    const mark = (x, y) => {
        if (x < 3 || x > 29 || y < 3 || y > 29) return false;
        if (x < 10) return (y < 10 ? (x - 10) ** 2 + (y - 10) ** 2 : (x - 3) ** 2 + Math.max(0, y - 22) ** 2) <= 49;
        if (x > 22) return (y > 22 ? (x - 22) ** 2 + (y - 22) ** 2 : (x - 29) ** 2 + Math.max(0, 10 - y) ** 2) <= 49;
        const top = 3 + (x - 10) * 1.25;
        return y >= top && y <= top + 11;
    };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let covered = 0, ink = 0;
        for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
            const dx = x + (i + .5) / 4 - w / 2;
            const dy = y + (j + .5) / 4 - h / 2;
            if (Math.hypot(Math.max(0, Math.abs(dx) - w / 2 + radius), Math.max(0, Math.abs(dy) - h / 2 + radius)) > radius) continue;
            covered++;
            if (mark(dx / s * 1.25 + 16, dy / s * 1.25 + 16)) ink++;
        }
        if (!covered) continue;
        const tint = c => Math.round(c + (255 - c) * ink / covered);
        set(x, y, tint(13), tint(98), tint(115), Math.round(255 * covered / 16));
    }
    if (alert) {
        const r = size * .27, cx = size - r, cy = size - r, ring = size * .07;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            let dot = 0, gap = 0;
            for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) {
                const away = Math.hypot(x + (i + .5) / 4 - cx, y + (j + .5) / 4 - cy);
                if (away <= r) dot++; else if (away <= r + ring) gap++;
            }
            const i = (y * w + x) * 4;
            if (gap) px[i + 3] = Math.round(px[i + 3] * (1 - gap / 16));
            if (!dot) continue;
            const k = dot / 16, under = px[i + 3] / 255 * (1 - k);
            [224, 58, 44].forEach((c, n) => { px[i + n] = Math.round((c * k + px[i + n] * under) / (k + under)); });
            px[i + 3] = Math.round(255 * (k + under));
        }
    }
    return pngFromRGBA(px, w, h);
}

const outDir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'tray.png'), draw(16));
fs.writeFileSync(path.join(outDir, 'tray@2x.png'), draw(32));
fs.writeFileSync(path.join(outDir, 'tray-alert.png'), draw(16, true));
fs.writeFileSync(path.join(outDir, 'tray-alert@2x.png'), draw(32, true));
fs.writeFileSync(path.join(outDir, 'icon.png'), draw(512));
console.log('Icons written to', outDir);
