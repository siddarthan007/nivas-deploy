'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const repository = 'siddarthan007/nivas-deploy';
const base = 'https://github.com/' + repository;
const identity = base + '/.github/workflows/sign-print-bridge.yml@refs/heads/main';
const releasePage = base + '/releases/latest';
const policy = {
    certificateIssuer: 'https://token.actions.githubusercontent.com',
    // Sigstore treats the identity as a regular expression.
    certificateIdentityURI: '^' + identity.replaceAll('.', '\\.') + '$',
    tlogThreshold: 1, ctLogThreshold: 1, timeout: 8000, retry: 1,
};

function requireValid(condition) {
    if (!condition) throw new Error('Release signature or file list does not match');
}

async function fetchBundle(version) {
    const response = await fetch(base + '/releases/download/v' + version + '/nivas-bridge.sigstore.json', {
        signal: AbortSignal.timeout(15000),
    });
    if (!response.ok || !response.body) throw new Error('Signature not available');
    let data = '';
    for await (const chunk of response.body) {
        data += Buffer.from(chunk).toString('ascii');
        requireValid(data.length <= 256 * 1024);
    }
    return JSON.parse(data);
}

async function verifyBundle(bundle) {
    // Load the verifier only for a new release. Do not delay printing or startup.
    await require('sigstore').verify(bundle, policy);
}

function expectedInstaller(version, platform, arch) {
    const stem = 'Nivas-Print-Bridge-';
    if (platform === 'win32' && arch === 'x64') return stem + 'Setup-' + version + '.exe';
    if (platform === 'linux' && arch === 'x64') return stem + version + '-x86_64.AppImage';
    if (platform === 'darwin' && ['arm64', 'x64'].includes(arch)) return stem + version + '-' + arch + '.zip';
    throw new Error('Unsupported installer architecture');
}

async function authorizeRelease(info, { platform = process.platform, arch = process.arch,
    load = fetchBundle, verify = verifyBundle } = {}) {
    const version = info.version;
    requireValid(typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version));
    const installer = expectedInstaller(version, platform, arch);
    const bundle = await load(version);
    requireValid(bundle.dsseEnvelope?.payloadType === 'application/vnd.in-toto+json');
    await verify(bundle);
    const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
    const { predicate, subject } = statement;
    requireValid(statement._type === 'https://in-toto.io/Statement/v1' &&
        statement.predicateType === base + '/print-bridge-release/v1' &&
        predicate.repository === repository && predicate.tag === 'v' + version);
    requireValid(!info.packages && Array.isArray(info.files) && info.files.length === (platform === 'darwin' ? 4 : 1));
    const allowed = new Set(platform === 'darwin'
        ? ['arm64','x64'].flatMap(cpu => ['zip','dmg'].map(ext => 'Nivas-Print-Bridge-' + version + '-' + cpu + '.' + ext))
        : [installer]);
    for (const file of info.files) {
        requireValid(allowed.delete(file.url) && !file.packageInfo &&
            typeof file.sha512 === 'string' && file.sha512 === predicate.sha512[file.url]);
    }
    const matches = subject.filter(item => item.name === installer);
    requireValid(matches.length === 1 && /^[a-f0-9]{64}$/.test(matches[0].digest.sha256));
    return matches[0].digest.sha256;
}

async function verifyDownload(file, digest) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    requireValid(hash.digest('hex') === digest);
}

module.exports = { authorizeRelease, verifyDownload, releasePage, policy };
