'use strict';

const $ = (id) => document.getElementById(id);
const [form, code, address, where, say, go, show] = ['form', 'code', 'address', 'where', 'say', 'go', 'show'].map($);
let isKnown = false;
let busy = false;

function tell(text, tone = '') {
    say.hidden = !text;
    say.textContent = text;
    say.dataset.tone = tone;
}

function complain(field, text) {
    field.setAttribute('aria-invalid', 'true');
    field.focus();
    tell(text, 'bad');
}

window.nivas.load().then(({ apiUrl, hasPrintKey, isRefused, hotelName }) => {
    isKnown = hasPrintKey;
    if (!hasPrintKey) return;
    address.value = apiUrl;
    document.body.classList.toggle('is-connected', !isRefused);
    $('title').textContent = isRefused ? 'Enter the new connection code' : hotelName ? `Connected to ${hotelName}` : 'Connected to Nivas';
    $('lead').textContent = isRefused ? 'A new one was made in Nivas, so the old one stopped working.' : 'A new code is only needed after one was made in Nivas, or for another hotel.';
});

async function connect() {
    if (busy) return;
    const text = code.value.trim();
    if (!text) return complain(code, isKnown ? 'Paste the new connection code first.' : 'Paste the connection code first.');
    // An older Nivas gives only the key, and does not say where it belongs.
    if (!text.includes('#') && !address.value.trim()) {
        where.hidden = false;
        return complain(address, 'This code does not say where your Nivas is. Enter its address too.');
    }
    busy = true;
    go.disabled = true;
    tell('Connecting to Nivas', 'busy');
    const answer = await window.nivas.save({ code: text, address: address.value }).catch(() => null);
    busy = false;
    go.disabled = false;
    if (!answer || !answer.ok) {
        if (!text.includes('#')) where.hidden = false;
        return complain(code, (answer && answer.error) || 'That did not work. Try again.');
    }
    tell('');
    code.value = '';
    $('done-title').textContent = answer.hotelName ? `Connected to ${answer.hotelName}` : 'Connected to Nivas';
    form.hidden = true;
    $('done').hidden = false;
    document.body.classList.add('is-connected');
    $('done-title').focus();
}

form.addEventListener('submit', (event) => { event.preventDefault(); connect(); });
for (const field of [code, address]) field.addEventListener('input', () => { field.removeAttribute('aria-invalid'); if (!busy) tell(''); });
// A whole code was pasted, so there is nothing left to press.
code.addEventListener('paste', () => setTimeout(() => { if (/^\S+#\S{16,}$/.test(code.value.trim())) connect(); }));
show.addEventListener('click', () => {
    const hidden = code.type === 'password';
    code.type = hidden ? 'text' : 'password';
    show.textContent = hidden ? 'Hide' : 'Show';
    show.setAttribute('aria-label', hidden ? 'Hide the code' : 'Show the code');
    show.setAttribute('aria-pressed', String(hidden));
});
$('printers').addEventListener('click', () => window.nivas.showPrinters());
