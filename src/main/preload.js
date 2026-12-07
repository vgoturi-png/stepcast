'use strict';

// Exposes a small, explicit API to the renderer. No Node access is given to the page.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, payload) => ipcRenderer.invoke(channel, payload);

contextBridge.exposeInMainWorld('recorder', {
  appInfo: () => invoke('app:info'),
  listSources: () => invoke('sources:list'),
  prepareCapture: (payload) => invoke('capture:prepare', payload),
  selectArea: (sourceId) => invoke('area:select', { sourceId }),
  setMainVisible: (visible) => invoke('main:visible', Boolean(visible)),
  reportControl: (info) => ipcRenderer.send('control:report', info),
  onControlAction: (callback) => ipcRenderer.on('control:action', (_e, action) => callback(action)),
  onControlSet: (callback) => ipcRenderer.on('control:set', (_e, payload) => callback(payload)),
  saveRecording: (payload) => invoke('recording:save', payload),
  saveScreenshot: (payload) => invoke('screenshot:save', payload),
  setRecordingState: (active) => ipcRenderer.send('recording:state', Boolean(active)),
  notifyRecordingSaved: () => ipcRenderer.send('recording:saved'),
  onStopRequest: (callback) => ipcRenderer.on('recording:stop-now', () => callback()),
  library: {
    list: (query) => invoke('library:list', { query }),
    rename: (id, title) => invoke('library:rename', { id, title }),
    remove: (id) => invoke('library:delete', { id }),
    exportCopy: (id) => invoke('library:export', { id }),
    open: (id) => invoke('library:open', { id }),
    reveal: (id) => invoke('library:reveal', { id }),
    gif: (id) => invoke('library:gif', { id }),
    summary: () => invoke('library:summary'),
    refresh: () => invoke('library:refresh'),
    forget: (id) => invoke('library:forget', { id }),
  },
  storage: {
    info: () => invoke('storage:info'),
    change: () => invoke('storage:change'),
    reset: () => invoke('storage:reset'),
    openFolder: (folderPath) => invoke('folder:open', folderPath),
  },
});
