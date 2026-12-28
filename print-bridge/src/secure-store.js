'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* Windows ACLs govern access */ }
}

function writePrivateFileAtomic(file, data) {
    const dir = path.dirname(file);
    ensurePrivateDir(dir);
    const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
        fs.writeFileSync(temp, data, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(temp, 0o600); } catch { /* Windows ACLs govern access */ }
        fs.renameSync(temp, file);
        try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs govern access */ }
    } finally {
        try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* best effort */ }
    }
}

// Secrets (the print-queue pairing key) are encrypted with the OS keychain via
// Electron's safeStorage (DPAPI on Windows, Keychain on macOS) so a read of the
// config file alone does not yield a usable credential. Falls back to null when
// the platform keychain is unavailable; callers then keep the plaintext field
// inside the 0600 private file.
function encryptSecret(plain) {
    if (!plain) return null;
    try {
        const { safeStorage } = require('electron');
        if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
            return safeStorage.encryptString(plain).toString('base64');
        }
    } catch { /* keychain unavailable in this environment */ }
    return null;
}

function decryptSecret(encoded) {
    if (!encoded) return null;
    try {
        const { safeStorage } = require('electron');
        if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
            return safeStorage.decryptString(Buffer.from(encoded, 'base64'));
        }
    } catch { /* keychain unavailable or rotated; treat as absent */ }
    return null;
}

module.exports = { ensurePrivateDir, writePrivateFileAtomic, encryptSecret, decryptSecret };
