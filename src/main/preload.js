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
  steps: {
    start: (session) => invoke('steps:start', { session }),
    begin: () => invoke('steps:begin'),
    pause: () => invoke('steps:pause'),
    resume: () => invoke('steps:resume'),
    stop: () => invoke('steps:stop'),
    onCount: (callback) => ipcRenderer.on('steps:count', (_e, count) => callback(count)),
  },
  guide: {
    get: (id) => invoke('guide:get', { id }),
    save: (id, guide) => invoke('guide:save', { id, guide }),
    updateStep: (stepId, change) => invoke('guide:step', { stepId, change }),
    fromScreenshots: (id) => invoke('guide:fromScreenshots', { id }),
    export: (id, format) => invoke('guide:export', { id, format }),
    reveal: (filePath) => invoke('guide:reveal', { filePath }),
  },
  library: {
    trim: (id, start, end) => invoke('library:trim', { id, start, end }),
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
