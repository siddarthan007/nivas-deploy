'use strict';

const MAX_PAIRING_KEY_LENGTH = 512;

function normalizeApiUrl(value) {
    const source = String(value || '').trim().replace(/\/+$/, '');
    if (!source) return '';
    let url;
    try { url = new URL(source); } catch { throw new Error('That is not a web address. It looks like app.yourhotel.com.'); }
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
        throw new Error('Use an http or https address without embedded credentials.');
    }
    // URL() strips an explicit :80. Validate the original address before normalizing.
    if (url.protocol === 'http:' && !/^http:\/\/(?:app\.)?localhost$/i.test(source)) {
        throw new Error('The address has to start with https://. Only http://localhost and http://app.localhost work without it.');
    }
    if (url.search || url.hash) throw new Error('Leave out everything after the name of the website, without a query.');
    return url.toString().replace(/\/$/, '');
}

function normalizePairingKey(value, { allowEmpty = true } = {}) {
    const key = String(value || '').trim();
    if (!key && allowEmpty) return '';
    if (key.length < 16 || key.length > MAX_PAIRING_KEY_LENGTH || /\s/.test(key)) {
        throw new Error('That is not a connection code. Copy it again in Nivas.');
    }
    return key;
}

function normalizeConfig(input = {}, existing = {}) {
    const apiUrl = normalizeApiUrl(input.apiUrl != null ? input.apiUrl : existing.apiUrl);
    const providedKey = input.printKey == null ? '' : normalizePairingKey(input.printKey);
    if (!providedKey && existing.printKey && existing.apiUrl && apiUrl !== normalizeApiUrl(existing.apiUrl)) {
        throw new Error('Paste the connection code for this address. The saved one belongs to another.');
    }
    const printKey = providedKey || normalizePairingKey(existing.printKey);
    return {
        apiUrl,
        printKey,
        stations: input.stations ?? existing.stations ?? null,
        virtualPrinters: input.virtualPrinters ?? existing.virtualPrinters ?? null,
    };
}

/**
 * The connection code holds where Nivas is and the key: "https://app.yourhotel.com#pbk_...".
 * An older Nivas shows only the key; then a person types the address, or pastes it from the browser.
 */
function readForm({ code = '', address = '' } = {}) {
    const text = String(code).trim();
    const split = text.indexOf('#');
    if (split > 0) return { apiUrl: text.slice(0, split), printKey: text.slice(split + 1) };
    let apiUrl = String(address).trim().replace(/\/+$/, '');
    if (apiUrl && !/^https?:\/\//i.test(apiUrl)) apiUrl = `${/^(?:app\.)?localhost(?:\/|$)/i.test(apiUrl) ? 'http' : 'https'}://${apiUrl}`;
    // Copied while a page of Nivas was open.
    apiUrl = apiUrl.replace(/^(https?:\/\/[^/?#]+)\/(?:hotel|admin|login)(?:[/?#].*)?$/i, '$1');
    return { apiUrl, printKey: text };
}

function checkPing(body) {
    if (!body || !body.data || body.data.ok !== true) {
        return { ok: false, error: 'This code does not lead to Nivas. Copy it again in Nivas under Settings, Printers.' };
    }
    return { ok: true, hotelName: typeof body.data.hotelName === 'string' ? body.data.hotelName : null };
}

function readQueue(body) {
    const jobs = body && body.data && body.data.jobs;
    if (!Array.isArray(jobs)) throw new Error('This is not a Nivas queue response.');
    return jobs;
}

module.exports = { checkPing, readForm, readQueue, normalizeApiUrl, normalizePairingKey, normalizeConfig };
