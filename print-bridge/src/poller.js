'use strict';

const { bridgeRequest } = require('./bridge-request');
const { readQueue } = require('./config');

// Polls the Nivas backend's print queue and prints each job locally. This is what
// makes an order from ANY source (waiter phone app, web POS, API) print
// automatically at the right station - the bridge pulls jobs and renders them.
//
// Config: { apiUrl, printKey } supplied by main.js (config.json / env). The print
// key is the bridge's only credential (per hotel, copied from Settings).
//
// Uses the central print queue (queue.js) so cloud jobs and local WebSocket jobs
// to the same printer are serialized - no split-brain TCP races.
// Implements exponential backoff on failures to avoid thundering-herd DDOS
// when the backend recovers from an outage.

const { printKot, printInvoice, printFolioInvoice, printGuestPin, printEvReceipt } = require('./render');
const { isLocalSubnetIp } = require('./discovery');
const printQueue = require('./queue');
const { DebugStore } = require('./debug-store');
const virtualPrinter = require('./virtual-printer');
const { NUMBERED, validatePrintJob } = require('./protocol');
const { jobWords } = require('./status-page');
const { openJournal, loadDedup, writeDedup, getDedupFile } = require('./print-journal');

const POLL_MIN_MS = 2500;       // normal poll interval
const POLL_MAX_MS = 30000;      // max backoff (30s)
const ACK_RETRY_DELAY_MS = 2000; // delay between ack retries (outlast router blips)
const POLL_TIMEOUT_MS = 15000;   // per /poll request timeout
const ACK_TIMEOUT_MS = 8000;     // per /ack request timeout - short, so a slow ack can't stall the loop
// A lease expires after 90 seconds server-side. Renew while a job is waiting in
// its printer's serialized queue as well as while it is physically printing.
const LEASE_HEARTBEAT_MS = 20_000;
// The server gives a job to another computer once its lease has run out.
const LEASE_MS = 80_000;
// The hotel's name and its printers, for the status page.
const ABOUT_EVERY_MS = 60_000;
// Nivas takes a computer for switched off when it has said nothing for two minutes.
const REPORT_EVERY_MS = 30_000;
// A Nivas that does not know reports yet is asked again after an update.
const REPORT_AGAIN_MS = 60 * 60 * 1000;
const RECENT = 6;
// A job that failed is handed out again within two minutes.
const RETRY_WITHIN_MS = 150_000;

// Jobs handed to a printer and not finished yet. Polling goes on meanwhile, so a
// printer that is switched off never holds up another station's tickets.
const inFlight = new Set();

function startPoller({ getConfig, log = () => {}, onStatus = () => {}, getComputer = () => null, getPrinters = () => [], findPrinters = async () => [] }) {
    let timer = null;
    let running = false;
    let stopped = false;
    let connected = false;
    let pollInterval = POLL_MIN_MS;
    const activeLeases = new Set();
    const journal = openJournal();
    // Cut short, and the server answered without marking the copy: it is older than this bridge.
    const markHere = new Set();
    // For the status page: what is on its way to a printer, and what each printer said last.
    const waiting = new Map();
    const troubles = new Map();
    let about = { hotelName: null, printers: null };
    let aboutAt = 0;
    // For the status page: what came out last, and the printers in this network.
    const recent = [];
    let found = null;
    let searching = false;
    let reported = '';
    let reportAt = 0;
    let refusedUntil = 0;

    async function api(path, opts, key, base, timeoutMs = POLL_TIMEOUT_MS) {
        return bridgeRequest(base, path, {
            ...opts,
            headers: { 'Content-Type': 'application/json', 'x-print-key': key, ...(opts && opts.headers) },
            signal: AbortSignal.timeout(timeoutMs),
        });
    }

    // Ack with retries + delay to outlast blips; a short per-attempt timeout keeps
    // one unreachable-backend ack from stalling the rest of the batch.
    // `begun`: some of it may be on paper, so the server marks the next try as a copy.
    // Resolves to what the server answered, or to null when it did not take the ack.
    async function ackJob(cfg, { id: jobId, claimToken, ok, error, begun }) {
        const body = JSON.stringify({ jobId, claimToken, ok, error: error ? error.slice(0, 500) : undefined, begun: begun || undefined });
        for (let attempt = 0; attempt < 3; attempt++) {
            const res = await api('/ack', { method: 'POST', body }, cfg.printKey, cfg.apiUrl, ACK_TIMEOUT_MS).catch(() => null);
            if (res && res.ok) return (await res.json().catch(() => null)) || {};
            // Definitive auth or lease-ownership failures cannot succeed on retry.
            if (res && (res.status === 401 || res.status === 403 || res.status === 409)) return null;
            if (attempt < 2) await new Promise((r) => setTimeout(r, ACK_RETRY_DELAY_MS));
        }
        return null;
    }

    function startLeaseHeartbeat(cfg, jobId, claimToken, claimedAt) {
        let stoppedHeartbeat = false;
        let leaseLost = false;
        let heldUntil = claimedAt + LEASE_MS;
        let inFlight = false;
        let renewal = null;

        const renew = async () => {
            if (stoppedHeartbeat || inFlight) return;
            inFlight = true;
            const askedAt = Date.now();
            try {
                const res = await api('/heartbeat', {
                    method: 'POST',
                    body: JSON.stringify({ jobId, claimToken }),
                }, cfg.printKey, cfg.apiUrl, ACK_TIMEOUT_MS).catch(() => null);
                // A 409 is a definitive CAS failure. Transport errors are not: a
                // later heartbeat or ack may still reach the valid lease.
                if (res && res.status === 409) leaseLost = true;
                else if (res && res.ok) heldUntil = askedAt + LEASE_MS;
            } finally {
                inFlight = false;
            }
        };

        const triggerRenewal = () => { renewal = renew(); };
        const heartbeatTimer = setInterval(triggerRenewal, LEASE_HEARTBEAT_MS);
        const handle = {
            isValid: () => !leaseLost,
            /** Nobody else can have it. Without an answer for longer than a lease lasts, another computer may. */
            isHeld: () => !leaseLost && Date.now() < heldUntil,
            stop: async () => {
                stoppedHeartbeat = true;
                clearInterval(heartbeatTimer);
                activeLeases.delete(handle);
                // Do not leave a just-started renewal racing the final ACK.
                if (renewal) await renewal;
            },
        };
        activeLeases.add(handle);
        return handle;
    }

    async function printJob(job, content, lease, onStart) {
        const issue = validatePrintJob(job);
        if (issue) throw new Error(`Rejected print job: ${issue}`);
        const ip = job.printerIp; const port = job.printerPort || 9100; const pw = job.paperWidth || 80;
        if (!virtualPrinter.isVirtual(ip) && !isLocalSubnetIp(ip)) {
            throw new Error('Rejected print job: printer must be on a local subnet');
        }
        const draw = { INVOICE: printInvoice, FOLIO_INVOICE: printFolioInvoice, GUEST_PIN: printGuestPin, EV_RECEIPT: printEvReceipt }[job.type] || printKot;
        // The central queue keeps one printer's cloud and local jobs in a row;
        // different printers still print side by side.
        await printQueue.enqueue(ip, async () => {
            // It may have waited here for minutes behind a printer that was off.
            if (!lease.isHeld()) throw Object.assign(new Error('Another computer may have this ticket now.'), { givenAway: true });
            await draw(ip, port, content, pw, onStart);
        }, { type: job.type });
    }

    // Prints one claimed job and acks it, whatever the other printers are doing.
    async function runJob(cfg, job, claimedAt) {
        if (!job || typeof job.claimToken !== 'string' || !/^[a-f0-9]{32}$/i.test(job.claimToken)) return;
        if (inFlight.has(job.id)) return;
        inFlight.add(job.id);
        const lease = startLeaseHeartbeat(cfg, job.id, job.claimToken, claimedAt);
        const address = `${job.printerIp}:${job.printerPort || 9100}`;
        const before = waiting.get(job.id);
        waiting.set(job.id, { type: job.type, content: job.content, address, since: before ? before.since : claimedAt, seenAt: claimedAt });
        const answer = { id: job.id, claimToken: job.claimToken };
        let content = job.content;
        let begun = false;
        let result;
        const record = (status, error) => {
            if (virtualPrinter.isVirtual(job.printerIp)) return;
            DebugStore.addJob({
                type: job.type, ip: job.printerIp, port: job.printerPort || 9100,
                paperWidth: job.paperWidth || 80, payload: content, status, error, source: 'poller',
            });
        };
        try {
            // On paper already, only the server never heard of it: say so again.
            if (journal.isPrinted(job.id)) {
                waiting.delete(job.id);
                result = { ...answer, ok: true };
                return;
            }
            // Part of it may be on paper, and the server does not know.
            if (journal.isBegun(job.id)) {
                if (NUMBERED.has(job.type) && !markHere.has(job.id)) {
                    result = { ...answer, ok: false, begun: true, error: 'Printing stopped halfway. It prints again, marked as a copy.' };
                    return;
                }
                // The kitchen does not wait for a number, and an older server gives none.
                if (content && !content.reprint) content = { ...content, reprint: true, markedHere: true };
            }
            await printJob(job, content, lease, () => {
                begun = true;
                journal.begin(job.id);
            });
            // Remember that it came out before asking whether the lease still holds:
            // renewing it can fail while the printer is writing.
            journal.finish(job.id);
            markHere.delete(job.id);
            waiting.delete(job.id);
            troubles.delete(address);
            recent.unshift({ ...jobWords(job), address, at: Date.now() });
            recent.length = Math.min(recent.length, RECENT);
            record('PRINTED');
            if (!lease.isValid()) {
                log('Print completed after the lease changed. Waiting for the queue to reconcile.');
                return;
            }
            log(`Printed queued ${job.type} -> ${job.printerIp}:${job.printerPort || 9100}`);
            result = { ...answer, ok: true };
        } catch (err) {
            if (err && err.givenAway) {
                log(`Left ${job.type} in the queue: Nivas has not answered for too long.`);
                return;
            }
            const error = (err && err.message) || 'print failed';
            if (err && err.trouble) troubles.set(address, err.trouble);
            Object.assign(waiting.get(job.id), { error, seenAt: Date.now() });
            record('FAILED', error);
            log(`Queued print FAILED ${job.type}: ${error}`);
            result = { ...answer, ok: false, begun, error };
        } finally {
            // ACK while the lease heartbeat is still live. Its retry window must
            // not be allowed to expire behind other work.
            const heard = result && await ackJob(cfg, result);
            if (heard && result.begun) {
                if (heard.data && heard.data.marked) journal.forget(job.id);
                else markHere.add(job.id);
            }
            await lease.stop();
            inFlight.delete(job.id);
        }
    }

    // The key says which hotel this is; the server says what stands in it.
    async function askAbout(cfg) {
        if (Date.now() - aboutAt < ABOUT_EVERY_MS) return;
        aboutAt = Date.now();
        const res = await api('/ping', { method: 'GET' }, cfg.printKey, cfg.apiUrl).catch(() => null);
        const data = res && res.ok && (await res.json().catch(() => null));
        if (data && data.data) about = { hotelName: data.data.hotelName || null, printers: Array.isArray(data.data.printers) ? data.data.printers : null };
    }

    /** Tells Nivas how this computer and its printers are, so that the settings show it on any device. */
    async function report(cfg, search) {
        const computer = getComputer();
        if (!computer) return;
        const printers = getPrinters().slice(0, 64).map(({ ip, port, online, trouble }) => ({ ip, port, online: !!online, trouble: trouble ? trouble.slice(0, 200) : undefined }));
        const now = JSON.stringify([computer, printers]);
        if (Date.now() < refusedUntil || (!search && reported === now && Date.now() < reportAt + REPORT_EVERY_MS)) return;
        reported = now;
        reportAt = Date.now();
        const body = JSON.stringify({ computer: { ...computer, printers, found: search || undefined } });
        const res = await api('/heartbeat', { method: 'POST', body }, cfg.printKey, cfg.apiUrl, ACK_TIMEOUT_MS).catch(() => null);
        if (res && !res.ok && res.status < 500 && res.status !== 429) refusedUntil = Date.now() + REPORT_AGAIN_MS;
    }

    async function search(cfg) {
        if (searching) return;
        searching = true;
        try {
            found = await findPrinters();
            log(`Looked for printers: ${found.length} found`);
            if (!stopped) await report(cfg, found);
        } catch (err) {
            found ??= [];
            log(`Could not look for printers: ${(err && err.message) || err}`);
        } finally {
            searching = false;
        }
    }

    async function tick() {
        if (running || stopped) return;
        const cfg = getConfig();
        if (!cfg || !cfg.apiUrl || !cfg.printKey) { connected = false; onStatus({ connected: false, configured: false }); return; }
        running = true;
        const askedAt = Date.now();
        try {
            const computer = getComputer();
            const res = await api('/poll', { method: 'GET', headers: computer ? { 'x-print-computer': computer.id } : {} }, cfg.printKey, cfg.apiUrl);
            if (stopped) return;
            if (res.status === 401 || res.status === 403) {
                connected = false;
                pollInterval = Math.min(pollInterval * 2, POLL_MAX_MS);
                onStatus({ connected: false, configured: true, problem: 'refused' });
                return;
            }
            if (!res.ok) {
                if (connected) log(`Nivas answered ${res.status}`);
                connected = false;
                pollInterval = Math.min(pollInterval * 2, POLL_MAX_MS);
                onStatus({ connected: false, configured: true, problem: 'server' });
                return;
            }
            const answer = await res.json().catch(() => null);
            const jobs = readQueue(answer);
            if (stopped) return;
            pollInterval = POLL_MIN_MS;
            connected = true;
            onStatus({ connected: true, configured: true });
            void askAbout(cfg);
            void report(cfg);
            // Somebody adds a printer in Nivas, or this hotel has none yet.
            if (answer.data.search || (!found && about.printers && !about.printers.length)) void search(cfg);

            journal.prune();
            // The central queue keeps one printer's jobs in order; stations print in
            // parallel, and nothing here waits for them.
            for (const job of jobs) {
                runJob(cfg, job, askedAt).catch((err) => log(`Print job error: ${(err && err.message) || err}`));
            }
        } catch (err) {
            if (stopped) return;
            if (connected) log(`Nivas cannot be reached: ${(err && err.message) || err}`);
            connected = false;
            pollInterval = Math.min(pollInterval * 2, POLL_MAX_MS);
            onStatus({ connected: false, configured: true, problem: 'offline' });
        } finally {
            running = false;
        }
    }

    function scheduleNext() {
        if (stopped) return;
        timer = setTimeout(() => { tick().catch(() => {}).finally(scheduleNext); }, pollInterval);
    }
    tick().catch(() => {}).finally(scheduleNext);

    return {
        isBusy: () => running || inFlight.size > 0,
        isConnected: () => connected,
        about: () => about,
        recent: () => recent,
        /** Null until it has looked. */
        found: () => found,
        isSearching: () => searching,
        search: () => search(getConfig()),
        waiting: () => {
            for (const [id, { seenAt }] of waiting) if (!inFlight.has(id) && Date.now() - seenAt > RETRY_WITHIN_MS) waiting.delete(id);
            return [...waiting].map(([id, job]) => ({ ...job, id, isPrinting: inFlight.has(id) }));
        },
        troubleAt: (address) => troubles.get(address) || null,
        getPollInterval: () => pollInterval,
        stop: () => {
            stopped = true;
            if (timer) { clearTimeout(timer); timer = null; }
            for (const lease of [...activeLeases]) {
                try { void lease.stop(); } catch { /* ignore */ }
            }
            activeLeases.clear();
            journal.save();
        },
    };
}

module.exports = { startPoller, loadDedup, writeDedup, getDedupFile };
