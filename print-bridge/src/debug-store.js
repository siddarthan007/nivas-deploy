'use strict';

// Debug job store - persists print jobs to a local JSON file so the debug
// viewer page can list and replay them. Zero external dependencies: uses
// Node's fs module. Capped at MAX_JOBS (FIFO eviction) to bound disk usage.
//
// The store is opt-in: preview capture must be enabled (tray menu toggle) before
// jobs are captured. When disabled, addJob() is a no-op so printing is not
// affected in production.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ensurePrivateDir, writePrivateFileAtomic } = require('./secure-store');

const MAX_JOBS = 500;

function getDebugDir() {
    if (process.env.NIVAS_DEBUG_DIR) return process.env.NIVAS_DEBUG_DIR;
    if (process.env.APPDATA && process.platform === 'win32') {
        return path.join(process.env.APPDATA, 'nivas-print-bridge');
    }
    return path.join(os.homedir(), '.nivas-print-bridge');
}

const DEBUG_FILE = path.join(getDebugDir(), 'debug-jobs.json');

let enabled = false;
let jobs = [];
let saveTimer = null;
let dirty = false;

function ensureDir() {
    try {
        const dir = path.dirname(DEBUG_FILE);
        ensurePrivateDir(dir);
    } catch { /* ignore */ }
}

function load() {
    try {
        const raw = fs.readFileSync(DEBUG_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.jobs)) jobs = parsed.jobs.slice(-MAX_JOBS);
        if (typeof parsed.enabled === 'boolean') enabled = parsed.enabled;
    } catch { /* file doesn't exist or corrupt - start fresh */ }
}

function writeNow() {
    if (!dirty) return;
    dirty = false;
    ensureDir();
    try {
        // Debug captures can include guest PINs and folio details, so the
        // file is private and atomically replaced rather than world-readable.
        writePrivateFileAtomic(DEBUG_FILE, JSON.stringify({ enabled, jobs }, null, 2));
    } catch { /* ignore disk errors - preview capture is best-effort */ }
}

function persist() {
    dirty = true;
    // Debounce saves: batch rapid prints into one write.
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        writeNow();
    }, 500);
}

load();

const DebugStore = {
    isEnabled() { return enabled; },

    setEnabled(value) {
        enabled = !!value;
        persist();
        return enabled;
    },

    addJob(job) {
        if (!enabled) return null;
        // The PIN of a guest opens the guest's account. It is never kept.
        const payload = job.type === 'GUEST_PIN' && job.payload ? { ...job.payload, pin: '••••' } : job.payload;
        const entry = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            timestamp: new Date().toISOString(),
            type: job.type || 'UNKNOWN',
            ip: job.ip || '',
            port: job.port || 9100,
            paperWidth: job.paperWidth || 80,
            payload,
            status: job.status || 'PRINTED',
            error: job.error || null,
            source: job.source || 'ws',
        };
        jobs.push(entry);
        if (jobs.length > MAX_JOBS) jobs = jobs.slice(-MAX_JOBS);
        persist();
        return entry.id;
    },

    getAllJobs() {
        // Return newest first for the sidebar.
        return [...jobs].reverse();
    },

    getJob(id) {
        return jobs.find((j) => j.id === id) || null;
    },

    clearAll() {
        jobs = [];
        persist();
    },

    flush() {
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        writeNow();
    },

    getFilePath() { return DEBUG_FILE; },
};

module.exports = { DebugStore };
