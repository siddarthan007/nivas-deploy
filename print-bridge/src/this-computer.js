'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const { writePrivateFileAtomic } = require('./secure-store');

const MAX_NAME = 60;
const tidy = (name) => String(name || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);

/** What the settings of Nivas call this computer. The number tells two computers with one name apart. */
function openComputer(file, hostname = os.hostname()) {
    let kept = {};
    try { kept = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { /* first start */ }
    let id = /^[A-Za-z0-9-]{8,64}$/.test(kept.id) ? kept.id : null;
    let name = tidy(kept.name);
    const save = () => writePrivateFileAtomic(file, JSON.stringify({ id, name }));
    if (!id) {
        id = crypto.randomUUID();
        try { save(); } catch { /* a new number at the next start */ }
    }
    return {
        get: () => ({ id, name: name || tidy(hostname) || 'Computer' }),
        rename(next) { name = tidy(next); save(); },
    };
}

module.exports = { openComputer };
