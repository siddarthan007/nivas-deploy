'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nivas', {
    load: () => ipcRenderer.invoke('config:load'),
    save: (form) => ipcRenderer.invoke('config:save', form),
    showPrinters: () => ipcRenderer.invoke('config:printers'),
});
