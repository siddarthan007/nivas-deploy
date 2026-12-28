'use strict';

// Bridge jobs are structured data, never ESC/POS bytes or HTML. Keeping this
// check at the transport boundary prevents control-code injection into a
// network printer and bounds malformed/cyclic-looking JSON before rendering.
const PRINT_TYPES = new Set(['KOT', 'INVOICE', 'FOLIO_INVOICE', 'GUEST_PIN', 'EV_RECEIPT', 'TEST']);
// Every print of these carries its number, which only Nivas can give.
const NUMBERED = new Set(['INVOICE', 'FOLIO_INVOICE', 'EV_RECEIPT']);
const MAX_STRING_LENGTH = 4096;
const MAX_DEPTH = 8;
const MAX_ENTRIES = 2000; // a bill for a long stay runs to hundreds of printed lines
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function validPaperWidth(width) {
    return width == null || Number(width) === 58 || Number(width) === 80;
}

function validatePayload(value, depth = 0) {
    if (depth > MAX_DEPTH) return 'payload is nested too deeply';
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return null;
    if (typeof value === 'string') {
        if (value.length > MAX_STRING_LENGTH) return 'payload contains an overlong text field';
        if (CONTROL_CHARS.test(value)) return 'payload contains unsupported control characters';
        return null;
    }
    if (Array.isArray(value)) {
        if (value.length > MAX_ENTRIES) return 'payload contains too many entries';
        for (const item of value) {
            const issue = validatePayload(item, depth + 1);
            if (issue) return issue;
        }
        return null;
    }
    if (typeof value === 'object') {
        const entries = Object.entries(value);
        if (entries.length > 100) return 'payload contains too many fields';
        for (const [key, item] of entries) {
            if (key.length > 128 || CONTROL_CHARS.test(key)) return 'payload contains an invalid field name';
            const issue = validatePayload(item, depth + 1);
            if (issue) return issue;
        }
        return null;
    }
    return 'payload contains an unsupported value';
}

function validatePrintJob(job, { requireEndpoint = true } = {}) {
    if (!job || typeof job !== 'object') return 'job must be an object';
    if (!PRINT_TYPES.has(job.type)) return 'unsupported print job type';
    if (!validPaperWidth(job.paperWidth)) return 'paper width must be 58 or 80 mm';
    if (requireEndpoint && (typeof job.printerIp !== 'string' || !job.printerIp.trim())) return 'printer address is required';
    if (requireEndpoint && job.printerPort != null && (!Number.isInteger(Number(job.printerPort)) || Number(job.printerPort) < 1 || Number(job.printerPort) > 65535)) return 'printer port is invalid';
    return validatePayload(job.content != null ? job.content : job.payload);
}

module.exports = { PRINT_TYPES, NUMBERED, validPaperWidth, validatePayload, validatePrintJob };
