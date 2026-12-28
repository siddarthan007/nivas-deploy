'use strict';

// Sends one ticket to a network printer. Where the printer can answer, it is
// asked whether it is able to print: before the ticket, and again once the
// ticket has had time to come out. Many printers never answer. That means
// "unknown" and the ticket prints as it always has: silence is never a fault.

const net = require('net');

const IDLE_LIMIT_MS = 7000;
const ANSWER_LIMIT_MS = 500;
const CHECK_LIMIT_MS = 3000; // a busy printer on a slow Wi-Fi takes its time
const ASK_AGAIN_AFTER_MS = 60 * 60 * 1000;

const OFFLINE_STATUS = 2;
const PAPER_STATUS = 4;

const silentUntil = new Map(); // address -> when to ask a silent printer again
// Printers that have reported "ready" at least once. A printer that only ever
// reports trouble may have a faulty sensor, and must not be kept from printing.
const believed = new Set();

function connect({ ip, port }, limit = IDLE_LIMIT_MS) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({ host: ip, port, timeout: limit });
        socket.once('connect', () => resolve(socket));
        socket.on('error', reject); // stays attached: a late error must not crash the app
        socket.on('timeout', () => socket.destroy(new Error('Socket timeout')));
        socket.resume();
    });
}

function send(socket, bytes) {
    return new Promise((resolve, reject) => {
        const dropped = () => reject(new Error('the connection closed'));
        socket.once('close', dropped);
        socket.write(bytes, (err) => {
            socket.off('close', dropped);
            if (err) reject(err);
            else resolve();
        });
    });
}

// DLE EOT n. An answer is one byte with fixed bits 0xx1xx10; anything else on
// the wire is not one. Resolves to null when no answer comes.
function ask(socket, n) {
    return new Promise((resolve) => {
        const finish = (answer) => {
            clearTimeout(limit);
            socket.off('data', listen);
            socket.off('close', hungUp);
            resolve(answer);
        };
        const listen = (data) => {
            const answer = data.find((byte) => (byte & 0x93) === 0x12);
            if (answer !== undefined) finish(answer);
        };
        const hungUp = () => finish(null);
        const limit = setTimeout(() => finish(null), ANSWER_LIMIT_MS);
        if (socket.destroyed) return hungUp();
        socket.on('data', listen);
        socket.once('close', hungUp);
        socket.write(Buffer.from([0x10, 0x04, n]));
    });
}

// null: no answer. Otherwise { trouble } with a sentence for staff, or '' when ready.
async function readStatus(socket) {
    const offline = await ask(socket, OFFLINE_STATUS);
    const paper = offline === null ? null : await ask(socket, PAPER_STATUS);
    if (paper === null) return null;
    if (offline & 0x04) return { trouble: 'has its cover open. Close the cover' };
    if ((paper & 0x60) === 0x60) return { trouble: 'is out of paper. Put in a new roll' };
    if (offline & 0x40) return { trouble: 'reports an error. Clear any paper jam and restart it' };
    return { trouble: '' };
}

function faultOf(status, address, ip) {
    if (!status) return null;
    if (!status.trouble) believed.add(address);
    if (!status.trouble || !believed.has(address)) return null;
    const fault = new Error(`The printer at ${ip} ${status.trouble}, then print this ticket again.`);
    return Object.assign(fault, { printerFault: true, trouble: `It ${status.trouble}.` });
}

/**
 * Rejects when the printer cannot be reached, or says it could not print the ticket.
 * `onStart` runs right before the ticket goes out: until then nothing can be on paper.
 */
async function sendTicket({ ip, port }, bytes, printMs, onStart = () => {}) {
    const address = `${ip}:${port}`;
    let socket = await connect({ ip, port });
    try {
        let status = null;
        if (Date.now() >= (silentUntil.get(address) || 0)) {
            status = await readStatus(socket);
            if (!status) {
                silentUntil.set(address, Date.now() + ASK_AGAIN_AFTER_MS);
                // Some printers hang up on a question but still print.
                if (socket.destroyed) socket = await connect({ ip, port });
            }
        }
        const faultBefore = faultOf(status, address, ip);
        if (faultBefore) throw faultBefore;

        if (socket.destroyed) throw new Error('the connection closed before the ticket was sent');
        onStart();
        try {
            await send(socket, bytes);
        } catch {
            throw Object.assign(
                new Error(`The connection to the printer at ${ip} broke while the ticket was printing. Check that the printer is on, then print this ticket again.`),
                { printerFault: true, partlyPrinted: true, trouble: 'It lost the connection while it printed. Check that it is on.' },
            );
        }
        if (!status) return;

        await new Promise((resolve) => setTimeout(resolve, printMs));
        const faultAfter = faultOf(await readStatus(socket), address, ip);
        if (faultAfter) {
            faultAfter.partlyPrinted = true;
            throw faultAfter;
        }
    } finally {
        // Not destroy(): an answer that arrives late would then reset the
        // connection, and the printer could drop the rest of its ticket. A
        // printer that keeps its side open is let go by the idle limit.
        socket.end();
    }
}

/**
 * Whether the printer is there, and what keeps it from printing where it can say so.
 * It is only questioned once it has answered while printing: some printers hang up on a question.
 */
async function checkPrinter({ ip, port }) {
    let socket;
    try {
        socket = await connect({ ip, port }, CHECK_LIMIT_MS);
    } catch {
        return { online: false };
    }
    const status = believed.has(`${ip}:${port}`) ? await readStatus(socket) : null;
    socket.destroy();
    // Without an answer nothing is known, which is not the same as nothing being wrong.
    return status ? { online: true, trouble: status.trouble && `It ${status.trouble}.` } : { online: true };
}

module.exports = { sendTicket, checkPrinter };
