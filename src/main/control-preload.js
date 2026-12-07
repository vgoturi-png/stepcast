'use strict';

// Bridge for the side control panel only: a fixed set of actions and settings, plus updates.
const { contextBridge, ipcRenderer } = require('electron');

const ACTIONS = new Set(['start', 'pause', 'shot', 'stop', 'show', 'close', 'settings']);
const SETTINGS = new Set(['quality', 'mic', 'sysaudio', 'webcam', 'stepmode']);

contextBridge.exposeInMainWorld('controlApi', {
  action: (name) => {
    if (ACTIONS.has(name)) ipcRenderer.send('control:action', name);
  },
  setting: (key, value) => {
    if (SETTINGS.has(key)) ipcRenderer.send('control:set', { key, value });
  },
  onUpdate: (callback) => ipcRenderer.on('control:update', (_e, info) => callback(info)),
});
