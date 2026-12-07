'use strict';

const { app, BrowserWindow, ipcMain, desktopCapturer, dialog, shell, session, Menu, screen, globalShortcut } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
// In the packaged app, FFmpeg is unpacked next to app.asar (it must run as a real file).
const ffmpegPath = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
const storage = require('./storage');
const media = require('./media');
const { startStepSession } = require('./steps');
const guide = require('./guide');

const E2E_TEST = process.argv.includes('--e2e'); // records a short clip through the real UI, then checks the library
const E2E_MIC = process.argv.includes('--e2e-mic'); // also ticks Microphone, using Chromium's fake audio device
const E2E_WINDOW = (process.argv.find((a) => a.startsWith('--e2e-window=')) || '').slice('--e2e-window='.length); // pick a window whose name contains this text
const E2E_SYSTEM = process.argv.includes('--e2e-system'); // also ticks System audio
if (E2E_MIC) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}
const E2E_STEPS = process.argv.includes('--e2e-steps'); // also checks Step mode, guide export and trim
const SMOKE_TEST = process.argv.includes('--smoke') || E2E_TEST;
const WINDOW_TITLE = 'Stepcast';

let win = null;
let library = null;
let configFile = null;
let config = null;
let storageWarning = null;
let recordingActive = false;
let pendingCloseAfterSave = false;
let pendingCapture = null; // { sourceId, systemAudio } set just before getDisplayMedia
let quitting = false;

// ---------- helpers ----------

function requireLibrary() {
  if (!library) throw new Error('The library is not ready yet.');
  return library;
}

function recordingOrThrow(id) {
  const rec = requireLibrary().getRecording(Number(id));
  if (!rec) throw new Error('Recording not found.');
  return rec;
}

function nowStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}.${p(d.getSeconds())}`;
}

function fileUrl(absPath) {
  return pathToFileURL(absPath).href;
}

// Adds URLs the page can use directly; absolute paths stay in the main process.
function toRendererRecording(rec) {
  return {
    id: rec.id,
    title: rec.title,
    format: rec.format,
    resolution: rec.resolution,
    sourceName: rec.sourceName,
    createdAt: rec.createdAt,
    durationMs: rec.durationMs,
    sizeBytes: rec.sizeBytes,
    screenshotCount: rec.screenshotCount,
    stepCount: rec.stepCount,
    exists: rec.exists,
    fileUrl: rec.exists ? fileUrl(rec.filePath) : null,
    thumbnailUrl: rec.thumbnailPath && fs.existsSync(rec.thumbnailPath) ? fileUrl(rec.thumbnailPath) : null,
  };
}

async function openLibraryAt(root) {
  const lib = await storage.Library.open(root);
  lib.reconcile(); // flag missing videos in the newly chosen folder too
  library = lib;
  storageWarning = null;
  config.storageRoot = root;
  storage.writeConfig(configFile, config);
}

// ---------- startup ----------

async function boot() {
  configFile = path.join(app.getPath('userData'), 'config.json');
  if (E2E_TEST) {
    // Tests use a temp library so they never add recordings to the user's Documents folder.
    library = await storage.Library.open(path.join(os.tmpdir(), 'sr-e2e-library'));
    library.reconcile(); // startup check: flags recordings whose video files are missing
    return;
  }
  const defaultRoot = storage.defaultRoot(app.getPath('documents'));
  config = storage.readConfig(configFile, defaultRoot);
  try {
    library = await storage.Library.open(config.storageRoot);
  } catch (err) {
    // The custom folder is unavailable (drive unplugged, permissions). Use the default for this session
    // and keep the saved choice so the next start tries it again.
    storageWarning = `Could not open ${config.storageRoot} (${err.message}). Using ${defaultRoot} for now.`;
    console.error(storageWarning);
    library = await storage.Library.open(defaultRoot);
  }
  library.reconcile(); // startup check: flags recordings whose video files are missing
}

// ---------- IPC ----------

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    storageRoot: requireLibrary().root,
    defaultRoot: storage.defaultRoot(app.getPath('documents')),
    ffmpegAvailable: Boolean(ffmpegPath && fs.existsSync(ffmpegPath)),
    storageWarning,
  }));

  ipcMain.handle('sources:list', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 640, height: 360 },
      fetchWindowIcons: false,
    });
    return sources
      .filter((s) => s.name && s.name !== WINDOW_TITLE)
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
      }));
  });

  // Shows a transparent overlay on the chosen screen so the user can drag out an area.
  // Resolves to fractions of that screen (0..1), or null if cancelled.
  ipcMain.handle('area:select', async (_e, payload) => {
    const sourceId = String(payload?.sourceId || '');
    if (!sourceId.startsWith('screen:')) throw new Error('Area selection works on a screen, not a window.');
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const source = sources.find((s) => s.id === sourceId);
    const display = (source && screen.getAllDisplays().find((d) => String(d.id) === String(source.display_id)))
      || screen.getPrimaryDisplay();

    return new Promise((resolve) => {
      const overlay = new BrowserWindow({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        movable: false,
        fullscreenable: false,
        webPreferences: {
          preload: path.join(__dirname, 'area-preload.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      let settled = false;
      const finish = (rect) => {
        if (settled) return;
        settled = true;
        ipcMain.removeListener('area:done', onDone);
        ipcMain.removeListener('area:cancel', onCancel);
        if (!overlay.isDestroyed()) overlay.close();
        resolve(rect);
      };
      const onDone = (e, rect) => {
        if (e.sender === overlay.webContents) finish(rect);
      };
      const onCancel = (e) => {
        if (e.sender === overlay.webContents) finish(null);
      };
      ipcMain.on('area:done', onDone);
      ipcMain.on('area:cancel', onCancel);
      overlay.on('closed', () => finish(null));
      overlay.loadFile(path.join(__dirname, '..', 'renderer', 'area.html'));
    });
  });

  // Renderer asks to hide or show the main window (hidden while capturing so it is never recorded).
  ipcMain.handle('main:visible', (_e, visible) => {
    if (!win || win.isDestroyed()) return false;
    if (visible) showMainWindow();
    else win.hide();
    return true;
  });

  ipcMain.on('control:report', (_e, info) => {
    controlInfo = {
      settings: info?.settings ? { ...info.settings } : controlInfo.settings,
      state: String(info?.state || 'idle'),
      elapsedMs: Number(info?.elapsedMs) || 0,
      message: String(info?.message || ''),
    };
    pushControlInfo();
  });

  ipcMain.on('control:action', (_e, action) => {
    if (action === 'show') {
      showMainWindow();
      return;
    }
    if (action === 'settings') showMainWindow(); // then the app opens its settings page
    if (action === 'close') {
      // Only offered while idle, so closing never leaves a recording without controls.
      panelDismissed = true;
      if (controlWin && !controlWin.isDestroyed()) controlWin.hide();
      return;
    }
    if (win && !win.isDestroyed()) win.webContents.send('control:action', action);
  });

  // Quick settings changed in the side panel; the app applies them to the recording form.
  ipcMain.on('control:set', (_e, payload) => {
    const allowed = new Set(['quality', 'mic', 'sysaudio', 'webcam', 'stepmode']);
    if (!allowed.has(payload?.key) || !win || win.isDestroyed()) return;
    win.webContents.send('control:set', { key: payload.key, value: payload.value });
  });

  ipcMain.handle('capture:prepare', (_e, payload) => {
    pendingCapture = { sourceId: String(payload.sourceId), systemAudio: Boolean(payload.systemAudio) };
  });

  ipcMain.on('recording:state', (_e, active) => {
    recordingActive = Boolean(active);
  });

  ipcMain.on('recording:saved', () => {
    if (pendingCloseAfterSave && win) {
      pendingCloseAfterSave = false;
      quitting = true;
      win.close();
    }
  });

  ipcMain.handle('recording:save', async (_e, payload) => {
    const lib = requireLibrary();
    const data = Buffer.from(payload.data);
    if (data.length === 0) throw new Error('The recording is empty; nothing was saved.');

    const title = String(payload.title || '').trim() || `Recording ${nowStamp()}`;
    const base = storage.sanitizeName(title);

    // 1) Save the WebM into Recordings right away, so it appears in My Recordings at once.
    const webmPath = storage.uniquePath(lib.dirs.recordings, base, '.webm');
    fs.writeFileSync(webmPath, data, { flag: 'wx' });
    const filePath = webmPath;
    const format = 'webm';
    const warning = null;

    // 3) Thumbnail (optional).
    let thumbnailPath = null;
    try {
      thumbnailPath = storage.uniquePath(lib.dirs.thumbnails, base, '.jpg');
      await media.makeThumbnail(ffmpegPath, filePath, thumbnailPath);
    } catch (err) {
      console.error('Thumbnail failed:', err.message);
      thumbnailPath = null;
    }

    // 4) Catalog entry, then link screenshots taken during this recording.
    const rec = lib.addRecording({
      title,
      filePath,
      format,
      resolution: payload.resolution,
      sourceName: payload.sourceName,
      durationMs: payload.durationMs,
      thumbnailPath,
    });
    lib.linkSession(payload.session, rec.id);
    if (payload.stepMode) lib.markStepMode(rec.id);
    // 5) Convert to MP4 in the background; the recording is already usable as WebM.
    queueMp4Conversion({ lib, recordingId: rec.id, webmPath, base, crop: payload.crop || null, durationMs: payload.durationMs });
    return { recording: toRendererRecording(lib.getRecording(rec.id)), warning, converting: true }; // re-read: now includes linked steps
  });

  // ---------- step mode ----------
  // Watches mouse clicks only between steps:start and steps:stop, which the app calls around a recording.
  ipcMain.handle('steps:start', async (_e, payload) => {
    const session = String(payload?.session || '');
    if (!/^[\w-]{8,64}$/.test(session)) throw new Error('Invalid session.');
    await stopStepSession();
    const lib = requireLibrary();
    let count = 0;
    stepSession = startStepSession({
      dir: path.join(lib.dirs.screenshots, 'Steps', session),
      ownPid: process.pid,
      onStep: (step) => {
        lib.addStep({ ...step, session, filePath: step.file });
        count += 1;
        if (win && !win.isDestroyed()) win.webContents.send('steps:count', count);
      },
    });
    try {
      await stepSession.ready;
    } catch (err) {
      await stopStepSession();
      throw err;
    }
  });
  ipcMain.handle('steps:begin', () => stepSession?.begin());
  ipcMain.handle('steps:pause', () => stepSession?.pause());
  ipcMain.handle('steps:resume', () => stepSession?.resume());
  ipcMain.handle('steps:stop', () => stopStepSession());

  // ---------- guides ----------
  const guideData = (id) => {
    const lib = requireLibrary();
    const rec = recordingOrThrow(id);
    return {
      guide: lib.getGuide(rec.id),
      screenshotCount: rec.screenshotCount,
      stepMode: lib.usedStepMode(rec.id),
      steps: lib.listSteps(rec.id).map((s) => ({
        id: s.id,
        caption: s.caption,
        included: s.included,
        takenAtMs: s.takenAtMs,
        windowTitle: s.windowTitle,
        imageUrl: fs.existsSync(s.filePath) ? fileUrl(s.filePath) : null,
      })),
    };
  };
  ipcMain.handle('guide:get', (_e, payload) => guideData(payload.id));
  ipcMain.handle('guide:save', (_e, payload) => requireLibrary().saveGuide(Number(payload.id), payload.guide || {}));
  ipcMain.handle('guide:step', (_e, payload) => requireLibrary().updateStep(Number(payload.stepId), payload.change || {}));
  ipcMain.handle('guide:fromScreenshots', (_e, payload) => {
    requireLibrary().stepsFromScreenshots(recordingOrThrow(payload.id).id);
    return guideData(payload.id);
  });
  ipcMain.handle('guide:export', async (_e, payload) => {
    const lib = requireLibrary();
    const rec = recordingOrThrow(payload.id);
    const file = await guide.exportGuide({
      format: String(payload.format),
      outDir: lib.dirs.documentation,
      guide: lib.getGuide(rec.id),
      steps: lib.listSteps(rec.id).filter((s) => s.included),
    });
    return { filePath: file };
  });
  ipcMain.handle('guide:reveal', (_e, payload) => {
    const file = String(payload.filePath || '');
    if (storage.isInside(requireLibrary().dirs.documentation, file) && fs.existsSync(file)) shell.showItemInFolder(file);
  });

  // ---------- trim ----------
  // Saves the chosen part as a new recording. The original is only read.
  ipcMain.handle('library:trim', async (_e, payload) => {
    await mp4Queue; // a recording still being converted is trimmed from its finished MP4
    const lib = requireLibrary();
    const rec = recordingOrThrow(payload.id);
    if (!rec.exists) throw new Error('The video file is missing from the storage folder.');
    const start = Number(payload.start);
    const length = rec.durationMs / 1000;
    const end = Math.min(Number(payload.end), length || Number(payload.end));
    if (!(start >= 0) || !(end - start >= 0.5)) throw new Error('Choose an end time at least half a second after the start.');

    const title = `${rec.title} (trimmed)`;
    const base = storage.sanitizeName(title);
    const filePath = storage.uniquePath(lib.dirs.recordings, base, '.mp4');
    const result = await media.trimVideo(ffmpegPath, rec.filePath, filePath, start, end);
    let thumbnailPath = storage.uniquePath(lib.dirs.thumbnails, base, '.jpg');
    try {
      await media.makeThumbnail(ffmpegPath, filePath, thumbnailPath);
    } catch (err) {
      console.error('Thumbnail failed:', err.message);
      thumbnailPath = null;
    }
    const saved = lib.addRecording({
      title,
      filePath,
      format: 'mp4',
      resolution: rec.resolution,
      sourceName: rec.sourceName,
      durationMs: (result.end - result.start) * 1000,
      thumbnailPath,
    });
    return { recording: toRendererRecording(saved), mode: result.mode, start: result.start };
  });

  ipcMain.handle('screenshot:save', (_e, payload) => {
    const shot = requireLibrary().saveScreenshot(Buffer.from(payload.data), {
      session: payload.session || null,
      takenAtMs: payload.takenAtMs || 0,
    });
    return { id: shot.id, filePath: shot.filePath, fileUrl: fileUrl(shot.filePath) };
  });

  ipcMain.handle('library:list', (_e, payload) =>
    requireLibrary().listRecordings({ query: payload?.query || '' }).map(toRendererRecording));

  // Shared counts and sizes: My Recordings and Storage both read these.
  ipcMain.handle('library:summary', () => requireLibrary().summary());

  // Refresh button: re-check the catalog against the disk.
  ipcMain.handle('library:refresh', () => requireLibrary().reconcile());

  // Remove from library: catalog entry only, and only for recordings whose video is missing.
  ipcMain.handle('library:forget', (_e, payload) => requireLibrary().forget(Number(payload.id)));

  ipcMain.handle('library:rename', (_e, payload) =>
    toRendererRecording(requireLibrary().renameRecording(Number(payload.id), String(payload.title))));

  ipcMain.handle('library:delete', (_e, payload) => requireLibrary().deleteRecording(Number(payload.id)));

  ipcMain.handle('library:export', async (_e, payload) => {
    const rec = recordingOrThrow(payload.id);
    if (!rec.exists) throw new Error('The video file is missing from the storage folder.');
    const result = await dialog.showSaveDialog(win, {
      title: 'Save a copy',
      defaultPath: path.join(app.getPath('downloads'), path.basename(rec.filePath)),
      filters: [{ name: rec.format.toUpperCase(), extensions: [rec.format] }],
    });
    if (result.canceled || !result.filePath) return { saved: false };
    fs.copyFileSync(rec.filePath, result.filePath); // the copy is outside the library
    return { saved: true, filePath: result.filePath };
  });

  ipcMain.handle('library:open', async (_e, payload) => {
    const rec = recordingOrThrow(payload.id);
    const error = await shell.openPath(rec.filePath);
    if (error) throw new Error(error);
  });

  ipcMain.handle('library:reveal', (_e, payload) => {
    const rec = recordingOrThrow(payload.id);
    shell.showItemInFolder(rec.filePath);
  });

  // Makes a GIF next to the recording in the Recordings folder (never overwrites).
  ipcMain.handle('library:gif', async (_e, payload) => {
    const rec = recordingOrThrow(payload.id);
    if (!rec.exists) throw new Error('The video file is missing from the storage folder.');
    const lib = requireLibrary();
    const base = path.basename(rec.filePath, path.extname(rec.filePath));
    const gifPath = storage.uniquePath(lib.dirs.recordings, base, '.gif');
    await media.convertToGif(ffmpegPath, rec.filePath, gifPath);
    return { gifPath };
  });

  ipcMain.handle('storage:info', () => ({
    ...requireLibrary().stats(),
    defaultRoot: storage.defaultRoot(app.getPath('documents')),
  }));

  ipcMain.handle('storage:change', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose a folder for recordings',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return { changed: false };
    await openLibraryAt(result.filePaths[0]);
    return { changed: true, root: library.root };
  });

  ipcMain.handle('storage:reset', async () => {
    const root = storage.defaultRoot(app.getPath('documents'));
    await openLibraryAt(root);
    return { changed: true, root };
  });

  ipcMain.handle('folder:open', async (_e, folderPath) => {
    const lib = requireLibrary();
    const target = path.resolve(String(folderPath));
    if (!storage.isInside(lib.root, target)) throw new Error('That folder is outside the storage location.');
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
  });
}

// ---------- window ----------

// ---------- step mode session ----------
let stepSession = null;

async function stopStepSession() {
  const current = stepSession;
  stepSession = null;
  if (current) await current.stop();
}

// ---------- keyboard shortcuts ----------
// Work from any app: Alt+S starts or stops, Alt+Q pauses or resumes.
function registerShortcuts() {
  const send = (action) => {
    if (win && !win.isDestroyed()) win.webContents.send('control:action', action);
  };
  const tryRegister = (accelerator, handler) => {
    if (!globalShortcut.register(accelerator, handler)) {
      console.error(`Shortcut ${accelerator} is in use by another program.`);
    }
  };
  tryRegister('Alt+S', () => send(recordingActive ? 'stop' : 'start'));
  tryRegister('Alt+Q', () => send('pause'));
}

// ---------- side control panel ----------
// Shown only while the main window is hidden (during recording, or when the user hides the app).
// It is excluded from screen capture, so it never appears in a recording.
let controlWin = null;
let controlInfo = { state: 'idle', elapsedMs: 0, message: '', settings: null };
const CONTROL_WIDTH = 200;
const CONTROL_HEIGHT = 476;
let panelDismissed = false; // true after the user closes the panel; reset when the app is hidden again

// Bottom-right corner of the main screen, above the taskbar.
function controlBarBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: area.x + area.width - CONTROL_WIDTH - 14,
    y: area.y + area.height - CONTROL_HEIGHT - 14,
    width: CONTROL_WIDTH,
    height: CONTROL_HEIGHT,
  };
}

function ensureControlWindow() {
  if (controlWin && !controlWin.isDestroyed()) return controlWin;
  controlWin = new BrowserWindow({
    ...controlBarBounds(),
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'control-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  controlWin.setAlwaysOnTop(true, 'screen-saver');
  controlWin.setContentProtection(true); // keeps this panel out of screen recordings
  controlWin.on('closed', () => {
    controlWin = null;
  });
  controlWin.webContents.on('did-finish-load', pushControlInfo);
  controlWin.loadFile(path.join(__dirname, '..', 'renderer', 'control.html'));
  return controlWin;
}

function pushControlInfo() {
  if (controlWin && !controlWin.isDestroyed()) controlWin.webContents.send('control:update', controlInfo);
}

// Shows the panel when the main window is hidden, and hides it when the main window is shown.
function syncControlBar() {
  const mainShown = Boolean(win && !win.isDestroyed() && win.isVisible());
  if (quitting || !win || win.isDestroyed() || mainShown || panelDismissed) {
    if (controlWin && !controlWin.isDestroyed()) controlWin.hide();
    return;
  }
  ensureControlWindow();
  controlWin.setBounds(controlBarBounds());
  controlWin.show();
  pushControlInfo();
}

function showMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Background MP4 conversion. One at a time, so several saves don't fight for the CPU.
// If it fails, the WebM stays as the saved recording.
let mp4Queue = Promise.resolve();

// Time allowed for converting: at least 10 minutes, and 4 times the recording length for long ones.
function conversionTimeoutMs(durationMs) {
  const minutes10 = 10 * 60 * 1000;
  return Math.max(minutes10, 4 * Math.max(0, Number(durationMs) || 0));
}

function queueMp4Conversion(job) {
  mp4Queue = mp4Queue.then(() => convertWebmToMp4(job)).catch(() => {});
  return mp4Queue;
}

async function convertWebmToMp4({ lib, recordingId, webmPath, base, crop, durationMs }) {
  if (!fs.existsSync(webmPath)) return;
  // Encode to a temporary name and rename only when finished, so a cut-off run never leaves a half MP4 behind.
  const tmpPath = path.join(lib.dirs.recordings, `.converting-${recordingId}.mp4`);
  try {
    fs.rmSync(tmpPath, { force: true });
    await media.convertToMp4(ffmpegPath, webmPath, tmpPath, crop, conversionTimeoutMs(durationMs));
    const mp4Path = storage.uniquePath(lib.dirs.recordings, base, '.mp4');
    fs.renameSync(tmpPath, mp4Path);
    lib.setRecordingFile(recordingId, mp4Path, 'mp4');
    // The WebM goes to Trash, not deleted, in line with the rest of the app.
    fs.renameSync(webmPath, storage.uniquePath(lib.dirs.trash, base, '.webm'));
  } catch (err) {
    console.error('Background MP4 conversion failed; keeping the WebM:', err.message);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    show: false, // the side panel opens first; the app window is shown from the panel or the Start menu
    minWidth: 980,
    minHeight: 640,
    title: WINDOW_TITLE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false, // keeps the webcam bubble and timer running while the window is hidden
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);

  // The side panel is the default view: show it once the app has loaded.
  win.webContents.once('did-finish-load', syncControlBar);

  // Keep the side panel in step with the main window.
  win.on('show', syncControlBar);
  win.on('hide', () => {
    panelDismissed = false; // hiding the app again brings the panel back
    syncControlBar();
  });
  win.on('closed', () => {
    if (controlWin && !controlWin.isDestroyed()) controlWin.destroy();
    controlWin = null;
  });

  // Stop the page from navigating away from the app.
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  // Closing during a recording: ask first, then save before quitting.
  win.on('close', (event) => {
    if (quitting || !recordingActive) return;
    event.preventDefault();
    const choice = dialog.showMessageBoxSync(win, {
      type: 'warning',
      buttons: ['Keep recording', 'Stop, save and quit'],
      defaultId: 1,
      cancelId: 0,
      message: 'A recording is in progress.',
      detail: 'Stopping saves it to My Recordings before the app closes.',
    });
    if (choice === 1) {
      pendingCloseAfterSave = true;
      win.webContents.send('recording:stop-now');
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  if (SMOKE_TEST) {
    if (E2E_TEST) {
      win.webContents.on('console-message', (_e, level, message) => console.log(`RENDERER[${level}] ${message}`));
      win.webContents.on('render-process-gone', (_e, details) => console.log('RENDER_GONE ' + JSON.stringify(details)));
      win.webContents.on('did-navigate', (_e, url) => console.log('NAVIGATED ' + url));
    }
    win.webContents.once('did-finish-load', async () => {
      try {
        await new Promise((resolve) => setTimeout(resolve, 2500)); // let init() list sources
        const result = await win.webContents.executeJavaScript(`({
          bridge: typeof window.recorder === 'object',
          navItems: document.querySelectorAll('nav [data-view]').length,
          startButton: !!document.querySelector('#btn-start'),
          sourceOptions: document.querySelectorAll('#source option').length,
          storageHint: document.querySelector('#storage-hint')?.textContent || ''
        })`);
        console.log('SMOKE_RESULT ' + JSON.stringify(result));
        if (E2E_TEST) {
          const clicker = E2E_STEPS ? e2eClickWhenRecording() : null;
          const flow = await win.webContents.executeJavaScript(`(async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const msg = () => document.querySelector('#record-msg').textContent;
            const want = ${JSON.stringify(E2E_WINDOW)};
            const idx = want ? [...document.querySelectorAll('#source option')].findIndex((o) => o.textContent.includes(want)) : 0;
            if (idx < 0) throw new Error('No window matches: ' + want);
            document.querySelector('#source').selectedIndex = idx;
            document.querySelector('#mic').checked = ${E2E_MIC};
            document.querySelector('#sysaudio').checked = ${E2E_SYSTEM};
            document.querySelector('#stepmode').checked = ${E2E_STEPS};
            document.querySelector('#btn-start').click();
            await sleep(${E2E_STEPS ? 12000 : 3000});
            const afterStart = document.querySelector('#rec-state').textContent;
            document.querySelector('#btn-shot').click();
            await sleep(1000);
            const shotMessage = msg();
            document.querySelector('#btn-pause').click();
            await sleep(1000);
            document.querySelector('#btn-pause').click();
            await sleep(1000);
            document.querySelector('#btn-stop').click();
            for (let i = 0; i < 120; i++) {
              await sleep(500);
              if (/Saved|Save failed/.test(msg())) break;
            }
            return { afterStart, shotMessage, message: msg(), timer: document.querySelector('#timer').textContent };
          })()`, true);
          if (clicker) flow.clicker = await clicker;
          await mp4Queue; // let the background MP4 conversion finish before checking the library
          // Open the saved recording from My Recordings and check that the final file plays.
          Object.assign(flow, await win.webContents.executeJavaScript(`(async () => {
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            document.querySelector('nav [data-view="library"]').click();
            await sleep(1500);
            const cards = document.querySelectorAll('#library-list .rec');
            const img = document.querySelector('#library-list .thumb img');
            const open = [...document.querySelectorAll('#library-list .rec button')].find((b) => b.textContent === 'Open');
            if (!open) return { libraryCards: cards.length, playback: null };
            open.click();
            await sleep(2000);
            const video = document.querySelector('#detail-video');
            await video.play().catch(() => {});
            await sleep(1500);
            const playback = {
              file: decodeURIComponent(video.currentSrc.split('/').pop()),
              readyState: video.readyState,
              duration: Math.round(video.duration * 100) / 100,
              playedTo: Math.round(video.currentTime * 100) / 100,
              width: video.videoWidth,
              height: video.videoHeight,
            };
            video.pause();
            return { libraryCards: cards.length, thumbLoaded: img ? img.naturalWidth > 0 : false, playback };
          })()`, true));
          const lib = requireLibrary();
          const list = lib.listRecordings();
          const shots = list.length ? lib.listScreenshots(list[0].id) : [];
          console.log('E2E_FLOW ' + JSON.stringify(flow));
          console.log('E2E_LIBRARY ' + JSON.stringify(list.map((r) => ({
            title: r.title, format: r.format, exists: r.exists, durationMs: r.durationMs,
            sizeBytes: r.sizeBytes, hasThumb: !!r.thumbnailPath && fs.existsSync(r.thumbnailPath),
            screenshots: shots.length,
          }))));
          if (E2E_STEPS) await e2eGuideAndTrim(lib, list[0]);
        }
        // Show the window before switching views: a hidden window does not repaint, so captures would be stale.
        if (!win.isVisible()) showMainWindow();
        const viewArg = process.argv.find((a) => a.startsWith('--view='));
        const tabArg = process.argv.find((a) => a.startsWith('--tab='));
        if (viewArg) {
          const name = viewArg.slice('--view='.length);
          if (name === 'detail') {
            // Open the first recording's detail page from My Recordings.
            await win.webContents.executeJavaScript(`document.querySelector('nav [data-view="library"]').click()`);
            await new Promise((resolve) => setTimeout(resolve, 1200));
            await win.webContents.executeJavaScript(`[...document.querySelectorAll('#library-list .rec .actions button.primary')][0].click()`);
          } else {
            await win.webContents.executeJavaScript(`document.querySelector('nav [data-view="${name}"]').click()`);
          }
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
        if (tabArg) {
          await win.webContents.executeJavaScript(`document.querySelector('[data-tab="${tabArg.slice('--tab='.length)}"]').click()`);
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        await new Promise((resolve) => setTimeout(resolve, 1000)); // let tab and image transitions finish
        const shot = await win.webContents.capturePage();
        const shotName = viewArg ? `sr-view-${viewArg.slice(7)}${tabArg ? `-${tabArg.slice(6)}` : ''}.png` : 'sr-smoke.png';
        fs.writeFileSync(path.join(os.tmpdir(), shotName), shot.toPNG());
        app.exit(0);
      } catch (err) {
        console.error('SMOKE_ERROR', err);
        app.exit(1);
      }
    });
  }
}

// ---------- end-to-end checks for Step mode, guide export and trim (test runs only) ----------

async function e2eClickWhenRecording() {
  for (let i = 0; i < 300 && !recordingActive; i += 1) await new Promise((r) => setTimeout(r, 100));
  const script = path.join(app.getAppPath(), 'tests', 'e2e-click.ps1');
  return new Promise((resolve) => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', script],
      { windowsHide: false, timeout: 30000 }, (err, stdout, stderr) => resolve(err ? `failed: ${stderr || err.message}` : stdout.trim()));
  });
}

async function e2eGuideAndTrim(lib, recording) {
  const hash = () => require('crypto').createHash('sha256').update(fs.readFileSync(recording.filePath)).digest('hex');
  const before = hash();
  const run = (code) => win.webContents.executeJavaScript(`(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); ${code} })()`, true);
  const capture = async (name) => {
    await new Promise((r) => setTimeout(r, 900));
    fs.writeFileSync(path.join(os.tmpdir(), name), (await win.webContents.capturePage()).toPNG());
  };
  if (!win.isVisible()) showMainWindow();
  const guideResult = await run(`
    document.querySelector('nav [data-view="library"]').click(); await sleep(1500);
    [...document.querySelectorAll('#library-list .rec button')].find((b) => b.textContent === 'Create guide').click();
    await sleep(1500);
    const captions = () => [...document.querySelectorAll('#guide-steps textarea')];
    const loaded = captions().map((t) => t.value);
    if (captions().length) {
      captions()[0].value = 'Click Save report to keep your changes';
      captions()[0].dispatchEvent(new Event('input'));
    }
    const objective = document.querySelector('#guide-objective');
    objective.value = 'Save a report'; objective.dispatchEvent(new Event('input'));
    const messages = [];
    for (const format of ['docx', 'html', 'md']) {
      document.querySelector('#guide-exports [data-format="' + format + '"]').click();
      for (let i = 0; i < 40; i++) { await sleep(250); if (!/Exporting|Changes saved/.test(document.querySelector('#guide-msg').textContent)) break; }
      await sleep(300);
      messages.push(document.querySelector('#guide-msg').textContent);
    }
    document.querySelector('nav [data-view="library"]').click(); await sleep(1200);
    [...document.querySelectorAll('#library-list .rec button')].find((b) => b.textContent === 'Create guide').click();
    await sleep(1200);
    const reopened = document.querySelector('#view-detail').classList.contains('active') && !document.querySelector('#tab-docs').classList.contains('hidden');
    return { reopened, libraryError: document.querySelector('#library-msg').textContent, loaded, messages };
  `);
  await capture('sr-guide.png');
  const saved = lib.listSteps(recording.id);
  console.log('E2E_GUIDE ' + JSON.stringify({ ...guideResult, saved: saved.map((s) => ({ caption: s.caption, title: s.windowTitle, x: s.x, y: s.y, atMs: s.takenAtMs, file: s.filePath })) }));
  const trim = await run(`
    document.querySelector('[data-tab="overview"]').click(); await sleep(800);
    document.querySelector('#trim-start').value = '0:02.1';
    document.querySelector('#trim-end').value = '0:06';
    document.querySelector('#btn-trim').click();
    for (let i = 0; i < 60; i++) { await sleep(500); if (/Saved|failed/.test(document.querySelector('#trim-msg').textContent)) break; }
    document.querySelector('#trim-card').scrollIntoView({ block: 'end' });
    return document.querySelector('#trim-msg').textContent;
  `);
  await capture('sr-trim.png');
  console.log('E2E_TRIM ' + JSON.stringify({
    message: trim,
    originalUnchanged: hash() === before,
    recordings: lib.listRecordings().map((r) => ({ title: r.title, durationMs: r.durationMs, exists: r.exists })),
  }));
  await run("document.querySelector('nav [data-view=\"record\"]').click(); document.querySelector('#stepmode').scrollIntoView({ block: 'center' });");
  await capture('sr-record.png');
  if (controlWin && !controlWin.isDestroyed()) {
    controlWin.showInactive();
    await new Promise((r) => setTimeout(r, 900));
    fs.writeFileSync(path.join(os.tmpdir(), 'sr-panel.png'), (await controlWin.webContents.capturePage()).toPNG());
  }
}

// ---------- app lifecycle ----------

// Keep settings in the existing folder when the product name changes (Stepcast).
// (A --user-data-dir switch, used by test runs, takes precedence.)
if (!app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'screen-recorder-agent'));
}

if (!app.requestSingleInstanceLock()) {
  // Two instances would write the same catalog file.
  app.quit();
} else {
  // Opening Stepcast again while it runs must always show it: the window may be hidden and the side panel closed.
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(async () => {
    // Only the app's own page loads here. Allow microphone/camera ('media') and the
    // screen capture that the chosen desktop source needs ('display-capture'). Deny everything else.
    const ALLOWED_PERMISSIONS = new Set(['media', 'display-capture']);
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
      callback(ALLOWED_PERMISSIONS.has(permission));
    });
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission));
    registerIpc();
    // The renderer names the source it chose; this handler hands that source to getDisplayMedia.
    // System audio uses Electron's loopback (what the speakers play), not a desktop-constraint hack.
    session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
      const wanted = pendingCapture;
      pendingCapture = null;
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const video = sources.find((s) => s.id === wanted?.sourceId) || sources[0];
      if (!video) return callback(null);
      callback({ video, audio: wanted?.systemAudio ? 'loopback' : undefined });
    });
    await boot();
    createWindow();
    registerShortcuts();
  }).catch((err) => {
    console.error(err);
    dialog.showErrorBox('Stepcast could not start', String(err.message || err));
    app.quit();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    stepSession?.kill();
  });
}
