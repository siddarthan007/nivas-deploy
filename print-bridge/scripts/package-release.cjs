'use strict';

const { execFileSync } = require('node:child_process');
const { readdirSync } = require('node:fs');

function signingConfig(platform, env) {
    const config = { npmRebuild: false };
    if (!['win32', 'darwin'].includes(platform)) return config;
    const windows = platform === 'win32';
    const keys = windows
        ? ['WIN_CSC_LINK', 'WIN_CSC_KEY_PASSWORD', 'WIN_PUBLISHER_NAME']
        : ['CSC_LINK', 'CSC_KEY_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID'];
    const missing = keys.filter(key => !env[key]?.trim());
    if (missing.length === keys.length && env.REQUIRE_NATIVE_SIGNING !== 'true') {
        console.log('Release attestation only. No native signing identity configured.');
        return config;
    }
    if (missing.length) throw new Error('Incomplete signing setup. Missing ' + missing.join(', '));
    config.forceCodeSigning = true;
    if (windows) {
        config.win = { verifyUpdateCodeSignature: true, signtoolOptions: {
            publisherName: env.WIN_PUBLISHER_NAME, signingHashAlgorithms: ['sha256'],
        } };
    } else {
        config.mac = { hardenedRuntime: true, notarize: true };
        config.extraMetadata = { notarizedRelease: true };
    }
    return config;
}

async function run() {
    const { build, Platform } = require('electron-builder');
    const config = signingConfig(process.platform, process.env);
    // Unconfigured GitHub secrets arrive as empty strings.
    for (const key of ['CSC_LINK','CSC_KEY_PASSWORD','WIN_CSC_LINK','WIN_CSC_KEY_PASSWORD',
        'APPLE_ID','APPLE_APP_SPECIFIC_PASSWORD','APPLE_TEAM_ID']) {
        if (!process.env[key]) delete process.env[key];
    }
    await build({ targets: Platform.current().createTarget(), config, publish: 'never' });
    if (!config.forceCodeSigning) return;
    if (process.platform === 'win32') {
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
            $ErrorActionPreference = 'Stop'
            $files = @(Get-Item 'dist/win-unpacked/Nivas Print Bridge.exe') + @(Get-ChildItem 'dist/Nivas-Print-Bridge-Setup-*.exe')
            if ($files.Count -ne 2) { throw 'Unexpected Windows build output' }
            foreach ($file in $files) {
                $sig = Get-AuthenticodeSignature -LiteralPath $file.FullName
                if ($sig.Status -ne 'Valid' -or !$sig.TimeStamperCertificate -or
                    $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -ne $env:WIN_PUBLISHER_NAME) {
                    throw 'Publisher signature or timestamp did not verify'
                }
            }`], { stdio: 'inherit' });
    } else {
        const apps = readdirSync('dist').filter(dir => /^mac(-arm64)?$/.test(dir));
        if (apps.length !== 2) throw new Error('Expected both Mac architectures');
        for (const dir of apps) {
            const app = 'dist/' + dir + '/Nivas Print Bridge.app';
            execFileSync('codesign', ['--verify', '--deep', '--strict', app]);
            execFileSync('xcrun', ['stapler', 'validate', app]);
            execFileSync('spctl', ['--assess', '--type', 'execute', app]);
        }
    }
}

if (require.main === module) run().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { signingConfig };
