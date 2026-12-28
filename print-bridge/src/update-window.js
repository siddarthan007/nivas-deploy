'use strict';

const api = window.bridgeUpdates;
const button = document.querySelector('button');
const progress = document.querySelector('progress');
const heading = document.getElementById('heading');

api.subscribe(({ current, phase, next, progress: percent, failedAt }) => {
    const idle = 'Printing goes on meanwhile.';
    const states = {
        idle: ['Updates', 'Look for a newer version of Print Bridge.', 'Look now', 'check'],
        current: ['This is the newest version', 'Print Bridge looks for a new one every six hours.', 'Look again', 'check'],
        checking: ['Looking for a newer version', idle],
        authenticating: ['Checking that it comes from Nivas', idle],
        downloading: ['Downloading version ' + next, idle],
        verifying: ['Checking the download', idle],
        ready: ['Version ' + next + ' is ready', 'It installs between two prints and takes about a minute. You can also do it later.', 'Install now', 'install'],
        validating: ['Getting ready', 'Checking the download once more.'],
        waiting: ['Waiting for the last print', 'It installs as soon as the printers are done.', 'Install later', 'later'],
        installing: ['Installing', 'Print Bridge closes and starts again by itself.'],
        managed: ['Your administrator installs updates', 'Ask them for a newer version.'],
        manual: ['Install updates by hand', 'On this computer Print Bridge cannot update itself. Download the newest version and install it over this one.', 'Open the downloads', 'manual'],
        development: ['Test version', 'Only the installed program looks for updates.'],
        error: ['authenticating', 'verifying', 'validating'].includes(failedAt)
            ? ['The update was not installed', 'The download could not be checked. This version goes on printing. Try again later.', 'Try again', 'check']
            : failedAt === 'checking' ? ['Could not look for a newer version', 'Printing goes on. Check the internet of this computer, then try again.', 'Try again', 'check']
            : ['The download stopped', 'Printing goes on. Check the internet of this computer, then try again.', 'Try again', 'check'],
    };
    const [title, detail, label, action] = states[phase];
    document.body.dataset.phase = phase;
    document.body.dataset.busy = String(!action && !['managed','development'].includes(phase));
    if (heading.textContent !== title) {
        heading.textContent = title;
        document.getElementById('detail').textContent = detail;
    }
    progress.hidden = phase !== 'downloading';
    progress.value = percent || 0;
    document.getElementById('note').textContent = !progress.hidden ? Math.round(percent || 0) + '% downloaded' : 'Installed: version ' + current;
    button.hidden = !action;
    button.textContent = label || '';
    button.onclick = action ? () => api[action]() : null;
});
