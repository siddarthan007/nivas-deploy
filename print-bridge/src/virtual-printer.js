'use strict';

// Virtual printer infrastructure for the print bridge.
//
// Allows configuring "paper simulators" that go through the exact same
// render → queue → flush pipeline as real printers, but instead of
// opening a TCP socket, the ESC/POS output is captured and stored
// for the print preview.
//
// Paper simulators are configured in config.json:
//   "virtualPrinters": {
//     "Kitchen": { "paperWidth": 80 },
//     "Bar":     { "paperWidth": 58 }
//   }
//
// Each gets a synthetic IP in the 127.0.0.100+ range so they don't
// collide with real network printers. The port is always 9100.
//
// Paper simulators can also be added/removed at runtime via the
// /virtual-printers API - changes persist to config.json.

const { VirtualPrinter } = require('./debug-render');

const MAX_HISTORY = 20;
const BASE_IP = '127.0.0';

// Registry: virtualIp -> { name, ip, port, paperWidth, output, jobCount, history }
const registry = new Map();

// Config persistence callback - set by main.js on startup
let configSaveFn = null;
function setConfigSaveFn(fn) { configSaveFn = fn || null; }

function persistConfig() {
    if (!configSaveFn) return;
    const cfg = {};
    for (const info of registry.values()) {
        cfg[info.name] = { paperWidth: info.paperWidth };
    }
    configSaveFn({ virtualPrinters: cfg });
}

function nextAvailableIp() {
    for (let octet = 101; octet <= 254; octet++) {
        const candidate = `${BASE_IP}.${octet}`;
        if (!registry.has(candidate)) return candidate;
    }
    return null;
}

/**
 * Register paper simulators from config.
 * Called once on startup. Does NOT clear existing runtime-added printers
 * if called again - merges instead.
 */
function registerFromConfig(virtualPrinters) {
    if (!virtualPrinters || typeof virtualPrinters !== 'object') return registry;
    for (const [name, cfg] of Object.entries(virtualPrinters)) {
        // Skip if already registered (e.g. from a previous call)
        const existing = Array.from(registry.values()).find(v => v.name === name);
        if (existing) continue;
        const ip = nextAvailableIp();
        if (!ip) break;
        registry.set(ip, {
            name,
            ip,
            port: 9100,
            paperWidth: (cfg && cfg.paperWidth) || 80,
            output: null,
            jobCount: 0,
            history: [],
        });
    }
    return registry;
}

/**
 * Add a virtual printer at runtime.
 * Returns the created printer info or null if name already exists.
 */
function add(name, paperWidth) {
    if (!name) return null;
    const existing = Array.from(registry.values()).find(v => v.name === name);
    if (existing) return null;

    const ip = nextAvailableIp();
    if (!ip) return null;
    const info = {
        name,
        ip,
        port: 9100,
        paperWidth: paperWidth || 80,
        output: null,
        jobCount: 0,
        history: [],
    };
    registry.set(ip, info);
    persistConfig();
    return info;
}

/**
 * Remove a virtual printer by IP.
 */
function remove(ip) {
    const deleted = registry.delete(ip);
    if (deleted) persistConfig();
    return deleted;
}

/**
 * Check if an IP belongs to a virtual printer.
 */
function isVirtual(ip) {
    return registry.has(ip);
}

/**
 * Get virtual printer info by IP.
 */
function get(ip) {
    return registry.get(ip) || null;
}

/**
 * Get all paper simulators (sanitized for API - no internal HTML).
 */
function getAll() {
    return Array.from(registry.values()).map(v => ({
        name: v.name,
        ip: v.ip,
        port: v.port,
        paperWidth: v.paperWidth,
        jobCount: v.jobCount,
        hasOutput: !!v.output,
        history: v.history || [],
    }));
}

/**
 * Get full info including HTML output (for the detail endpoint).
 */
function getWithOutput(ip) {
    const info = registry.get(ip);
    if (!info) return null;
    return {
        name: info.name,
        ip: info.ip,
        paperWidth: info.paperWidth,
        jobCount: info.jobCount,
        html: info.output || '',
        history: info.history || [],
    };
}

/**
 * A preview that "prints" to its paper simulator instead of the network.
 */
class VirtualPrinterAdapter extends VirtualPrinter {
    constructor(ip, port, paperWidth) {
        super(paperWidth);
        this._ip = ip;
    }

    async execute() {
        const info = registry.get(this._ip);
        if (info) {
            info.output = await this.render();
            info.jobCount++;
            // Add to history
            if (!info.history) info.history = [];
            info.history.unshift({
                timestamp: new Date().toISOString(),
                jobCount: info.jobCount,
            });
            if (info.history.length > MAX_HISTORY) info.history.length = MAX_HISTORY;
        }
        return true;
    }
}

module.exports = {
    registerFromConfig,
    add,
    remove,
    isVirtual,
    get,
    getAll,
    getWithOutput,
    setConfigSaveFn,
    VirtualPrinterAdapter,
};
