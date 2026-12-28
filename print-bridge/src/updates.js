'use strict';

const { authorizeRelease, verifyDownload } = require('./release-trust');

function createUpdates({ updater, version, mode, notify, log, isPrinting, pausePrinting, resumePrinting,
    authorize = authorizeRelease, verify = verifyDownload }) {
    let state = { current: version, phase: mode === 'enabled' ? 'idle' : mode };
    let pending, retryTimer, checking = false;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowDowngrade = false;
    updater.allowPrerelease = false;
    updater.disableDifferentialDownload = true;
    function change(phase, details = {}) {
        state = { ...state, phase, ...details };
        notify(state);
    }
    function failed(error) {
        clearTimeout(retryTimer);
        if (state.phase === 'installing') resumePrinting();
        log('Update ' + state.phase + ' failed: ' + error.message);
        pending = null;
        change('error', { failedAt: state.phase });
    }
    updater.on('error', error => {
        if (state.phase === 'installing') failed(error);
        else log('Updater: ' + error.message);
    });
    updater.on('download-progress', progress => {
        if (state.phase === 'downloading') change('downloading', {
            progress: Math.max(0, Math.min(100, Math.floor(progress.percent || 0))),
        });
    });

    async function check() {
        if (checking || !['idle', 'current', 'error'].includes(state.phase)) return;
        checking = true;
        try {
            change('checking', { next: null, progress: 0 });
            const result = await updater.checkForUpdates();
            if (!result) throw new Error('Update provider unavailable');
            if (!result.isUpdateAvailable) return change('current');
            const info = result.updateInfo;
            change('authenticating');
            const digest = await authorize(info);
            change('downloading', { next: info.version });
            const files = await updater.downloadUpdate();
            if (files.length !== 1) throw new Error('Unexpected number of update files');
            change('verifying');
            await verify(files[0], digest);
            pending = { file: files[0], digest };
            change('ready');
        } catch (error) {
            failed(error);
        } finally {
            checking = false;
        }
    }

    function waitForPrinter() {
        if (state.phase !== 'waiting') change('waiting');
        retryTimer = setTimeout(install, 2000);
    }

    async function install() {
        if (!pending || !['ready','waiting'].includes(state.phase)) return;
        clearTimeout(retryTimer);
        try {
            if (isPrinting()) return waitForPrinter();
            // The user may have left the installer in the cache for days.
            change('validating');
            await verify(pending.file, pending.digest);
            if (isPrinting()) return waitForPrinter();
            pausePrinting();
            change('installing');
            updater.quitAndInstall(false, true);
        } catch (error) {
            failed(error);
        }
    }
    function later() {
        if (state.phase !== 'waiting') return;
        clearTimeout(retryTimer);
        change('ready');
    }
    return { state: () => state, check, install, later, stop: () => clearTimeout(retryTimer) };
}
module.exports = { createUpdates };
