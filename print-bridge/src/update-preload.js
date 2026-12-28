'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridgeUpdates', {
    subscribe(callback) {
        ipcRenderer.on('updates:state', (_event, state) => callback(state));
        ipcRenderer.invoke('updates:command', 'status').then(callback);
    },
    check: () => ipcRenderer.invoke('updates:command', 'check'),
    install: () => ipcRenderer.invoke('updates:command', 'install'),
    later: () => ipcRenderer.invoke('updates:command', 'later'),
    manual: () => ipcRenderer.invoke('updates:command', 'manual'),
});
