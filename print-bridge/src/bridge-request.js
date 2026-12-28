'use strict';

const http = require('node:http');
const { normalizeApiUrl } = require('./config');

// Node DNS resolution of app.localhost varies across systems. Connect only to
// loopback, keeping the chosen hostname for the quickstart nginx virtual host.
function bridgeRequest(base, path, options) {
    const address = normalizeApiUrl(base);
    if (!address) throw new Error('Missing Nivas address');
    const target = new URL(address + '/api/v1/print-bridge' + path);
    if (target.protocol === 'https:') return fetch(target.href, { ...options, redirect: 'error' });

    return new Promise((resolve, reject) => {
        const request = http.request({
            hostname: '127.0.0.1',
            path: target.pathname + target.search,
            method: options.method || 'GET',
            headers: { ...options.headers, Host: target.hostname },
            signal: options.signal,
        }, response => {
            const status = response.statusCode;
            const chunks = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => resolve({
                status, ok: status >= 200 && status < 300,
                json: async () => JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }));
        });
        request.on('error', reject);
        request.end(options.body);
    });
}

module.exports = { bridgeRequest };
