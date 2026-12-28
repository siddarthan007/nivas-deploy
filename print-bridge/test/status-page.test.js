'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { renderStatusPage, renderBody, summarise, connection, stationsFor } = require('../src/status-page');

const linked = { configured: true, connected: true };
const kitchen = { name: 'Kitchen', ip: '10.0.0.5', port: 9100, online: true };
const bar = { name: 'Bar', ip: '10.0.0.6', port: 9100, online: true };

test('a computer that is not connected yet offers to connect', () => {
    const html = renderBody({ queue: { configured: false }, printers: [] });
    assert.match(html, /Not connected to Nivas yet/);
    assert.match(html, /data-open="connect"/);
});

test('a code that was changed in Nivas asks for the new one', () => {
    const { tone, detail, button } = connection({ configured: true, problem: 'refused' });
    assert.equal(tone, 'bad');
    assert.match(detail, /Settings, Printers/);
    assert.equal(button, 'Enter the new code');
});

test('without internet a person reads what to do, and that nothing is lost', () => {
    const { headline, sub } = summarise({ queue: { configured: true, problem: 'offline' }, printers: [kitchen] });
    assert.equal(headline, 'No connection to Nivas');
    assert.match(sub, /internet of this computer/);
    assert.match(sub, /prints when it is back/);
});

test('one printer of two that is off or out of paper is named, with what helps', () => {
    const off = summarise({ queue: linked, printers: [kitchen, { ...bar, online: false }] });
    assert.deepEqual([off.tone, off.headline], ['warn', 'Bar: not answering']);
    const empty = summarise({ queue: linked, printers: [{ ...kitchen, trouble: 'It is out of paper. Put in a new roll.' }, bar] });
    assert.deepEqual([empty.tone, empty.headline], ['warn', 'Kitchen: out of paper']);
    assert.match(empty.sub, /Put in a new roll/);
    assert.equal(summarise({ queue: linked, printers: [{ ...kitchen, online: false }] }).tone, 'bad');
});

test('printers of an older setup are named by their stations, and text is escaped', () => {
    const stations = { MAIN_KITCHEN: { ip: '10.0.0.5', port: 9100 }, BAR: [{ ip: '10.0.0.6' }] };
    assert.deepEqual(stationsFor(kitchen, stations), ['MAIN_KITCHEN']);
    const html = renderStatusPage({ queue: linked, stations, printers: [{ ...kitchen, name: undefined }], hotelName: '<x>' });
    assert.match(html, /Main kitchen/);
    assert.doesNotMatch(html, /<x>/);
});

test('what is on the way says what and where, and never shows a door code', () => {
    const html = renderBody({
        queue: linked, printers: [kitchen], waiting: [
            { type: 'KOT', content: { place: 'Table 4' }, address: '10.0.0.5:9100', isPrinting: true },
            { type: 'GUEST_PIN', content: { roomNumber: '101', pin: '4711' }, address: '10.0.0.5:9100', error: 'x' },
        ],
    });
    assert.match(html, /Kitchen ticket.*Table 4/);
    assert.match(html, /Waits for the printer/);
    assert.match(html, /Room 101/);
    assert.doesNotMatch(html, /4711/);
});
