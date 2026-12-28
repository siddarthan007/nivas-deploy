'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const { createUpdates } = require('../src/updates');
const { authorizeRelease, verifyDownload, policy } = require('../src/release-trust');
const queue = require('../src/queue');
const { signingConfig } = require('../scripts/package-release.cjs');

const version = '4.0.0';
const url = 'Nivas-Print-Bridge-Setup-4.0.0.exe';
const sha512 = 'expected-hash';
const info = { version, files: [{ url, sha512 }] };
const digest = '1'.repeat(64);
function controller(overrides = {}) {
    const events = [];
    const updater = Object.assign(new EventEmitter(), {
        checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: info }),
        downloadUpdate: async () => ['cached-installer'],
        quitAndInstall: () => events.push('quit'),
    });
    const updates = createUpdates({ version: '3.0.0', updater, mode: 'enabled', log: () => {},
        notify: state => events.push(state.phase),
        authorize: async () => digest, verify: async () => {}, isPrinting: () => false,
        pausePrinting: () => events.push('pause'), resumePrinting: () => events.push('resume'),
        ...overrides });
    return { updater, updates, events };
}

test('only the exact production workflow identity is trusted', () => {
    const match = new RegExp(policy.certificateIdentityURI);
    const id = 'https://github.com/siddarthan007/nivas-deploy/.github/workflows/sign-print-bridge.yml@refs/heads/main';
    assert.ok(match.test(id));
    for (const fake of [id + '-copy', 'extra' + id, id.replace('github.com','githubXcom'), id.replace('main','test')]) {
        assert.equal(match.test(fake), false);
    }
    assert.equal(policy.certificateIssuer, 'https://token.actions.githubusercontent.com');
});

test('release binds platform, repository, version, checksums and filename', async () => {
    const repository = 'siddarthan007/nivas-deploy';
    const statement = {
        _type: 'https://in-toto.io/Statement/v1',
        predicateType: 'https://github.com/' + repository + '/print-bridge-release/v1',
        subject: [{ name: url, digest: { sha256: digest } }],
        predicate: { repository, tag: 'v' + version, sha512: { [url]: sha512 } },
    };
    const opts = { platform: 'win32', arch: 'x64', verify: async () => {},
        load: async () => ({ dsseEnvelope: { payloadType: 'application/vnd.in-toto+json',
            payload: Buffer.from(JSON.stringify(statement)).toString('base64') } }) };
    assert.equal(await authorizeRelease(info, opts), digest);
    await assert.rejects(authorizeRelease(info, { ...opts, verify: async () => { throw Error('signature'); } }));
    for (const change of [{ version: '../file' }, { version: '4.0.1' }, { packages: {} },
        { files: [{ url, sha512: 'tampered' }] }, { files: [{ url: 'https://example.com/' + url, sha512 }] }]) {
        await assert.rejects(authorizeRelease({ ...info, ...change }, opts));
    }
    statement.predicate.repository = 'different';
    await assert.rejects(authorizeRelease(info, opts));
});

test('the cached installer must still match the signed SHA-256', async () => {
    const expected = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
    await verifyDownload(__filename, expected);
    await assert.rejects(verifyDownload(__filename, digest));
});

test('checks coalesce and failures block install and allow retry', async () => {
    let attempts = 0;
    const { updates, events, updater } = controller({ authorize: async () => {
        if (++attempts === 1) throw Error('invalid');
        return digest;
    } });
    assert.equal(updater.autoInstallOnAppQuit, false);
    assert.equal(updater.autoDownload, false);
    assert.equal(updater.allowDowngrade, false);
    await Promise.all([updates.check(), updates.check()]);
    await updates.install();
    assert.equal(attempts, 1);
    assert.equal(updates.state().phase, 'error');
    assert.equal(events.includes('downloading'), false);
    updater.downloadUpdate = async () => { throw Error('network'); };
    await updates.check();
    assert.equal(updates.state().failedAt, 'downloading');
    updater.downloadUpdate = async () => ['cache'];
    await updates.check();
    assert.equal(updates.state().phase, 'ready');
    assert.equal(events.includes('quit'), false);
});

test('a changed download is blocked when staff restart later', async () => {
    let checks = 0;
    const { updates, events } = controller({ verify: async () => { if (++checks > 1) throw Error('changed'); } });
    await updates.check();
    await updates.install();
    assert.equal(updates.state().phase, 'error');
    assert.ok(!events.includes('quit') && !events.includes('pause'));
});

test('restart waits for the last print, can be postponed, and is single use', async () => {
    const { updates, events } = controller({ isPrinting: queue.isBusy });
    let finish;
    const job = queue.enqueue('printer', () => new Promise(resolve => { finish = resolve; }), { type: 'KOT' });
    await updates.check();
    await updates.install();
    assert.equal(updates.state().phase, 'waiting');
    updates.later();
    assert.equal(updates.state().phase, 'ready');
    finish();
    await job;
    await Promise.all([updates.install(), updates.install()]);
    assert.deepEqual(events.slice(-3), ['pause','installing','quit']);
    assert.equal(events.filter(e => e === 'quit').length, 1);
});

test('installer errors resume printing', async () => {
    const { updates, updater, events } = controller();
    updater.quitAndInstall = () => updater.emit('error', Error('install failed'));
    await updates.check();
    await updates.install();
    assert.deepEqual(events.slice(-2), ['resume','error']);
});

test('manual, managed and development installations cannot download or restart', async () => {
    for (const mode of ['manual','managed','development']) {
        const { updates, events } = controller({ mode });
        await updates.check();
        await updates.install();
        assert.deepEqual(events, []);
    }
});

test('native signing never falls back when required or partially configured', () => {
    assert.throws(() => signingConfig('darwin', { APPLE_ID: 'demo' }));
    assert.throws(() => signingConfig('win32', { REQUIRE_NATIVE_SIGNING: 'true' }));
    assert.throws(() => signingConfig('win32', { WIN_CSC_LINK: 'fixture' }));
    assert.equal(signingConfig('win32', { WIN_CSC_LINK: 'fixture', WIN_CSC_KEY_PASSWORD: 'fixture',
        WIN_PUBLISHER_NAME: 'Test' }).win.signtoolOptions.publisherName, 'Test');
    assert.equal(signingConfig('darwin', { APPLE_ID: 'demo', APPLE_TEAM_ID: 'team', APPLE_APP_SPECIFIC_PASSWORD: 'test',
        CSC_LINK: 'fixture', CSC_KEY_PASSWORD: 'fixture' }).mac.notarize, true);
});
