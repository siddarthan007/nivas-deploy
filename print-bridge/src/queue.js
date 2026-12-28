'use strict';

// Centralized print dispatcher - single source of truth for serializing
// jobs per printer IP. Both the WebSocket server (local POS) and the
// cloud poller push jobs through here, preventing split-brain races
// where two modules open simultaneous TCP sockets to the same printer
// and interleave ESC/POS bytes.
//
// Priority support: KOT jobs jump ahead of INVOICE jobs for the same
// printer (kitchen can't wait). Within the same priority, FIFO order
// is preserved.
//
// Memory: idle IPs are cleaned up after their chain settles to prevent
// unbounded Map growth from dynamic DHCP addresses.

let paused = false;
const printerChains = new Map();   // ip -> Promise (settled chain)
const printerQueues = new Map();   // ip -> Array of pending tasks
const MAX_QUEUE_DEPTH = Math.max(10, Number.parseInt(process.env.NIVAS_PRINT_QUEUE_LIMIT || '', 10) || 250);
let logFn = () => {};

function setLogger(fn) { logFn = fn || (() => {}); }

const PRIORITY = { KOT: 0, INVOICE: 1, FOLIO_INVOICE: 1, GUEST_PIN: 1, EV_RECEIPT: 1, TEST: 2, DEFAULT: 3 };

function getPriority(job) {
    if (job && job.type && PRIORITY[job.type] != null) return PRIORITY[job.type];
    if (job && job.priority != null) return job.priority;
    return PRIORITY.DEFAULT;
}

/**
 * Enqueue a print task for a specific printer IP.
 * Tasks for the same IP run serially; different IPs run in parallel.
 * KOTs are prioritized ahead of invoices for the same printer.
 * Returns a promise that resolves/rejects with the task's result.
 */
function enqueue(ip, taskFn, job) {
    if (paused) return Promise.reject(new Error('Print Bridge is restarting. Retry in a moment.'));
    // If no priority info, behave as before (simple chain)
    if (!job) return enqueueSimple(ip, taskFn);

    const priority = getPriority(job);
    let queue = printerQueues.get(ip);
    if (!queue) {
        queue = [];
        printerQueues.set(ip, queue);
    }
    if (queue.length >= MAX_QUEUE_DEPTH) {
        return Promise.reject(new Error(`Print queue for ${ip} is full; retry after pending jobs finish`));
    }

    // Insert by priority: find first item with lower priority (higher number)
    // and insert before it. Items with same priority stay FIFO.
    let insertIdx = queue.length;
    for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].priority <= priority) {
            insertIdx = i + 1;
            break;
        }
        insertIdx = i;
    }

    const entry = { taskFn, priority, resolve: null, reject: null };
    const promise = new Promise((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
    });
    queue.splice(insertIdx, 0, entry);

    // Ensure the drain loop is running for this IP
    drainQueue(ip);

    return promise;
}

function enqueueSimple(ip, taskFn) {
    const prev = printerChains.get(ip) || Promise.resolve();
    const next = prev.then(taskFn, taskFn);

    // Create the final chain link and store its exact reference
    const tail = next.catch((err) => {
        logFn(`Print queue error for ${ip}: ${(err && err.message) || err}`);
    });
    printerChains.set(ip, tail);

    // Clean up when this specific tail settles, IF it is still the tail
    tail.finally(() => {
        if (printerChains.get(ip) === tail) {
            printerChains.delete(ip);
        }
    });

    return next;
}

async function drainQueue(ip) {
    const queue = printerQueues.get(ip);
    if (!queue || queue.length === 0) return;
    // Prevent re-entry: if already draining, the loop will pick up new items
    if (queue._draining) return;
    queue._draining = true;

    try {
        while (queue.length > 0) {
            const entry = queue.shift();
            try {
                const result = await entry.taskFn();
                entry.resolve(result);
            } catch (err) {
                logFn(`Print queue error for ${ip}: ${(err && err.message) || err}`);
                entry.reject(err);
            }
        }
    } finally {
        queue._draining = false;
        // Clean up: if queue is empty, remove from Map to prevent memory leak
        if (queue.length === 0) {
            printerQueues.delete(ip);
        }
    }
}

/** Clear all queued chains (used on shutdown). */
function clear() {
    printerChains.clear();
    printerQueues.clear();
}

// The maps retain their current job until the printer promise settles.
function isBusy(ip) {
    return ip ? printerChains.has(ip) || printerQueues.has(ip) : printerChains.size > 0 || printerQueues.size > 0;
}
function setPaused(value) { paused = value; }

module.exports = { enqueue, clear, setLogger, PRIORITY, getPriority, isBusy, setPaused };
