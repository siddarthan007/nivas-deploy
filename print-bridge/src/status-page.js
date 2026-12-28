'use strict';

/**
 * The first page of Print Bridge: whether printing works, which printer needs a
 * hand, and what is on its way. Drawn on the server, so it stands without a
 * script; a small one then fetches it again every few seconds.
 */

const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The same names as in Nivas (packages/shared-utils/src/prints.ts).
const KINDS = { KOT: 'Kitchen ticket', INVOICE: 'Bill', FOLIO_INVOICE: 'Bill', EV_RECEIPT: 'Charging slip', GUEST_PIN: 'PIN slip', TEST: 'Test page' };
const clock = (at) => new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase();

/** Whether the bridge gets its work from Nivas, and what a person can do when it does not. */
function connection(queue) {
    const { configured, connected, problem } = queue || {};
    if (!configured) return { tone: 'idle', title: 'Not connected to Nivas yet', detail: 'It takes one code, which you copy in Nivas.', button: 'Connect to Nivas' };
    if (connected) return { tone: 'ok', title: 'Connected to Nivas' };
    if (problem === 'refused') return { tone: 'bad', title: 'Nivas has a new connection code', detail: 'Nothing prints until it is entered here. Copy it in Nivas under Settings, Printers.', button: 'Enter the new code' };
    if (problem === 'server') return { tone: 'bad', title: 'Nivas is not answering', detail: 'Nothing needs to be done here. What was ordered meanwhile prints when Nivas is back.' };
    if (problem === 'offline') return { tone: 'bad', title: 'No connection to Nivas', detail: 'Check the internet of this computer. What was ordered meanwhile prints when it is back.' };
    return { tone: 'idle', title: 'Connecting to Nivas' };
}

/** Station names that print to this address, from an older setup of the bridge. */
function stationsFor(printer, stations) {
    if (!stations || typeof stations !== 'object') return [];
    return Object.entries(stations).flatMap(([name, value]) => (Array.isArray(value) ? value : [value])
        .some((v) => v && v.ip === printer.ip && (v.port == null || Number(v.port) === Number(printer.port))) ? [name] : []);
}

function nameOf(printer, stations) {
    if (printer.name) return printer.name;
    const names = stationsFor(printer, stations).map((name) => {
        const text = String(name).replace(/[_-]+/g, ' ').trim().toLowerCase();
        return text.charAt(0).toUpperCase() + text.slice(1);
    });
    return names.join(', ') || 'Printer';
}

const stateOf = (printer) => {
    if (!printer.online) return { tone: 'bad', label: 'Not answering', detail: 'Switch it on, and check its cable.' };
    if (printer.trouble) return { tone: 'warn', label: /paper/.test(printer.trouble) ? 'Out of paper' : /cover/.test(printer.trouble) ? 'Cover open' : 'Needs a look', detail: printer.trouble };
    if (printer.printing) return { tone: 'ok', label: 'Printing' };
    return { tone: 'ok', label: 'Ready' };
};

function summarise({ queue, printers, stations }) {
    const real = (printers || []).filter((p) => !p.virtual);
    const link = connection(queue);
    if (link.tone !== 'ok') return { tone: link.tone, headline: link.title, sub: link.detail || '', button: link.button };
    if (!real.length) return { tone: 'idle', headline: 'No printers yet', sub: 'Add them in Nivas under Settings, Printers. They show up here by themselves.' };
    const stuck = real.map((printer) => ({ name: nameOf(printer, stations), ...stateOf(printer) })).filter(({ tone }) => tone !== 'ok');
    if (!stuck.length) return { tone: 'ok', headline: 'Printing works', sub: real.length === 1 ? 'The printer is ready.' : `${real.length === 2 ? 'Both' : `All ${real.length}`} printers are ready.` };
    const waits = 'What it should print waits, and comes out when it is back.';
    if (stuck.length === 1) return { tone: real.length === 1 ? 'bad' : 'warn', headline: `${stuck[0].name}: ${stuck[0].label.toLowerCase()}`, sub: `${stuck[0].detail} ${waits}` };
    if (stuck.length === real.length) return { tone: 'bad', headline: 'No printer can print', sub: 'Check that they are switched on, and that the router works. What they should print waits.' };
    return { tone: 'warn', headline: `${stuck.length} of ${real.length} printers need a look`, sub: 'What they should print waits, and comes out when they are back.' };
}

/** "Kitchen ticket" and "Table 4". The PIN of a guest never gets here. */
function jobWords({ type, content }) {
    const d = content || {};
    const named = (value) => value && value !== 'N/A';
    const where = d.place || (named(d.table) ? `Table ${d.table}` : named(d.room) ? `Room ${d.room}` : d.roomNumber ? `Room ${d.roomNumber}` : d.customerName);
    return { title: KINDS[type] || 'Print', where: where || d.invoiceNumber || '' };
}

const ICONS = {
    printer: '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/>',
    ok: '<path d="M20 6 9 17l-5-5"/>',
    warn: '<path d="M12 8v5"/><path d="M12 17h.01"/>',
    bad: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    idle: '<path d="M7 12h10"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
const badge = (tone, text) => `<span class="badge badge--${tone}">${esc(text)}</span>`;

const MARK = '<svg width="24" height="24" viewBox="0 0 40 40" aria-hidden="true"><rect width="40" height="40" rx="10" fill="#136A7C"/><path transform="translate(4 4)" d="M3 29V10a7 7 0 0 1 7-7l12 15V10a7 7 0 0 1 7-7v19a7 7 0 0 1-7 7L10 14v8a7 7 0 0 1-7 7Z" fill="#fff"/></svg>';

/** The head of every page of the bridge. */
function bar(active) {
    const tab = (href, id, label) => `<a href="${href}"${active === id ? ' aria-current="page"' : ''}>${label}</a>`;
    return `<header class="bar">
  <a class="bar__brand" href="/status" aria-label="Print Bridge">${MARK}<span>Print Bridge</span></a>
  <nav class="bar__tabs" aria-label="Pages">${tab('/status', 'status', 'Printing')}${tab('/debug', 'history', 'Printed')}${tab('/settings', 'settings', 'Settings')}${active === 'sim' ? tab('/virtual', 'sim', 'Practice printers') : ''}</nav>
</header>`;
}

const card = (id, title, rows, action = '') => `<section class="card" aria-labelledby="${id}"><header class="card__head"><h2 id="${id}">${title}</h2>${action}</header>${rows}</section>`;

/** What this computer sees in its network, while the hotel has no printers yet. */
function foundCard({ found, isSearching }) {
    if (!found && !isSearching) return '';
    const again = isSearching ? '' : '<button class="btn btn--quiet btn--sm" type="button" data-search>Look again</button>';
    if (isSearching) return card('found', 'Printers in your network', '<p class="card__note card__note--busy">Looking for printers</p>');
    if (!found.length) return card('found', 'Printers in your network', '<p class="card__note">None was found. Switch the printer on, and connect it to the router with its network cable or Wi-Fi. A printer that only has a USB cable cannot be used.</p>', again);
    return card('found', 'Printers in your network', `<ul class="rows">${found.map(({ ip, hostname }) => `<li class="row">
  <span class="row__icon">${icon('printer')}</span>
  <span class="row__main"><strong>${esc(hostname || ip)}</strong>${hostname ? `<small>${esc(ip)}</small>` : ''}</span>
</li>`).join('')}</ul>`, again);
}

/** The part that is fetched again. Also served alone (?view=fragment). */
function renderBody(data) {
    const s = summarise(data);
    const real = (data.printers || []).filter((p) => !p.virtual);
    const waiting = data.waiting || [];
    const isLinked = !!(data.queue && data.queue.configured);
    const printerAt = (address) => {
        const printer = real.find((each) => `${each.ip}:${each.port}` === address);
        return printer ? nameOf(printer, data.stations) : 'Printer';
    };
    const slip = (title, where, address, side) => `<li class="row">
  <span class="row__main"><strong>${esc(title)}${where ? `<span class="row__place">${esc(where)}</span>` : ''}</strong><small>${esc(printerAt(address))}</small></span>
  ${side}
</li>`;
    const printers = isLinked ? real.map((printer) => {
        const { tone, label, detail } = stateOf(printer);
        const name = nameOf(printer, data.stations);
        const about = tone === 'ok' ? printer.prints : detail;
        return `<li class="row">
  <span class="row__icon" data-tone="${tone}">${icon('printer')}</span>
  <span class="row__main"><strong>${esc(name)}</strong>${about ? `<small>${esc(about)}</small>` : ''}</span>
  ${badge(tone, label)}
  <button class="btn btn--quiet" type="button" data-test="${esc(printer.ip)}" data-port="${esc(printer.port)}" aria-label="Print a test page on ${esc(name)}"${printer.online ? '' : ' disabled'}>Test page</button>
</li>`;
    }).join('') : '';
    const jobs = waiting.map((job) => {
        const { title, where } = jobWords(job);
        return slip(title, where, job.address, job.isPrinting && !job.error ? badge('ok', 'Printing') : badge('warn', job.isPrinting ? 'Trying again' : 'Waits for the printer'));
    }).join('');
    const recent = (data.recent || []).map(({ title, where, address, at }) => slip(title, where, address, `<time class="row__time">${clock(at)}</time>`)).join('');

    return `<div class="status" id="status" data-tone="${esc(s.tone)}" data-headline="${esc(s.headline)}">
  <section class="unit" aria-label="How it stands">
    <div class="mouth mouth--big" data-tone="${esc(s.tone)}" aria-hidden="true"></div>
    <div class="feed"><div class="slip-shadow"><div class="slip torn">
      <span class="disc" data-tone="${esc(s.tone)}">${icon(s.tone)}</span>
      <h1>${esc(s.headline)}</h1>
      ${s.sub ? `<p>${esc(s.sub)}</p>` : ''}
      ${s.button ? `<button class="btn btn--ink" type="button" data-open="connect">${esc(s.button)}</button>` : ''}
      ${data.hotelName ? `<p class="slip__hotel">${esc(data.hotelName)}</p>` : ''}
    </div></div></div>
  </section>
  <div class="status__lists">
    ${data.update ? `<section class="card card--row"><span class="row__main"><strong>Version ${esc(data.update)} is ready</strong><small>It installs between two prints and takes a minute.</small></span><button class="btn btn--quiet" type="button" data-open="updates">Install</button></section>` : ''}
    ${printers ? card('printers', 'Printers', `<ul class="rows">${printers}</ul>`) : s.tone === 'idle' && data.queue && data.queue.connected ? foundCard(data) : ''}
    ${jobs ? card('waiting', 'On the way', `<ul class="rows">${jobs}</ul>`) : ''}
    ${recent ? card('recent', 'Printed last', `<ul class="rows rows--close">${recent}</ul>`)
        : !jobs && s.tone === 'ok' ? '<section class="card card--quiet"><p>Nothing is waiting. New bills and tickets print at once.</p></section>' : ''}
    ${printers && ['ok', 'warn'].includes(s.tone) ? '<p class="status__foot">You can close this window. Printing goes on.</p>' : ''}
  </div>
</div>`;
}

const page = (title, active, body, script) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/bridge-ui.css">
</head>
<body>
${bar(active)}
${body}
<script src="/bridge-ui.js"></script>
<script src="/${script}"></script>
</body>
</html>`;

function renderStatusPage(data) {
    return page('Print Bridge', 'status', `<main class="page">
  <p class="alarm" id="lost" role="status" hidden>Print Bridge does not answer. Start it again from the start menu.</p>
  ${renderBody(data)}
  <p class="visually-hidden" aria-live="polite" id="said">${esc(summarise(data).headline)}</p>
</main>`, 'status-window.js');
}

/** Everything that is set once: the connection, the name of this computer, starting with it, and updates. */
function renderSettingsPage({ queue, hotelName, host, computerName, startsWithComputer, version, update }) {
    const link = connection(queue);
    const isLinked = !!(queue && queue.configured);
    return page('Settings, Print Bridge', 'settings', `<main class="page page--narrow">
  <h1 class="page-title">Settings</h1>
  ${card('connection', 'Connection', `<div class="row">
    <span class="row__icon" data-tone="${link.tone}">${icon('link')}</span>
    <span class="row__main"><strong>${esc(isLinked ? hotelName || 'Nivas' : 'Not connected yet')}</strong>${host ? `<small>${esc(host)}</small>` : ''}</span>
    ${isLinked ? badge(link.tone, link.tone === 'ok' ? 'Connected' : link.tone === 'idle' ? 'Connecting' : queue.problem === 'refused' ? 'New code needed' : 'No connection') : ''}
    <button class="btn btn--quiet" type="button" data-open="connect">${isLinked ? 'Enter a new code' : 'Connect to Nivas'}</button>
  </div>
  <form class="row" id="name-form" novalidate>
    <label class="row__main" for="computer-name"><strong>Name of this computer</strong><small>Nivas shows it under Settings, Printers.</small></label>
    <input class="input row__input" id="computer-name" name="computerName" maxlength="60" autocomplete="off" spellcheck="false" value="${esc(computerName)}">
    <button class="btn btn--quiet" type="submit" disabled>Save</button>
  </form>`)}
  ${card('program', 'Print Bridge', `<div class="row">
    <label class="row__main" for="autostart"><strong>Start with this computer</strong><small>So that printing works after a restart.</small></label>
    <span class="switch"><input type="checkbox" role="switch" id="autostart"${startsWithComputer ? ' checked' : ''}><label class="switch__track" for="autostart" aria-hidden="true"></label></span>
  </div>
  <div class="row"><span class="row__main"><strong>Version ${esc(version)}</strong>${update ? `<small>Version ${esc(update)} is ready.</small>` : ''}</span><button class="btn btn--quiet" type="button" data-open="updates">${update ? 'Install' : 'Look for updates'}</button></div>
  <div class="row"><span class="row__main"><strong>Practice printers</strong><small>They print on this screen instead of paper.</small></span><a class="btn btn--quiet" href="/virtual">Open</a></div>
  <div class="row"><span class="row__main"><strong>Log for support</strong></span><button class="btn btn--quiet" type="button" data-open="log" aria-label="Open the log for support">Open</button></div>`)}
</main>`, 'settings-window.js');
}

module.exports = { renderStatusPage, renderBody, renderSettingsPage, connection, summarise, stationsFor, stateOf, jobWords, bar };
