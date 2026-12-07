'use strict';

// Renderer: recording controls, library, storage and settings. All data goes through window.recorder (preload).

const api = window.recorder;
const $ = (selector) => document.querySelector(selector);

const SETTINGS_KEY = 'screenRecorder.settings';
const DEFAULT_SETTINGS = { quality: '1080p', mic: false, systemAudio: false };
const RESOLUTIONS = {
  '720p': { width: 1280, height: 720, bitrate: 4000000 },
  '1080p': { width: 1920, height: 1080, bitrate: 8000000 },
  '4K': { width: 3840, height: 2160, bitrate: 35000000 },
};

// rec.state: 'idle' | 'recording' | 'paused' | 'saving'
const rec = {
  state: 'idle',
  recorder: null,
  streams: [],
  audioCtx: null,
  chunks: [],
  session: null,
  sourceName: '',
  resolution: '1080p',
  startedAt: 0,
  pausedAt: 0,
  pausedMs: 0,
  durationMs: 0,
  tick: null,
  crop: null,        // { x, y, w, h } as fractions of the screen, or null for the whole screen
  compositor: null,  // webcam bubble compositor while a recording uses one
  steps: false,      // true while Step mode is capturing clicks for this recording
};
let pendingSave = null;   // payload kept when saving fails, so the user can retry

// ---------- helpers ----------

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

function say(element, text, kind = '') {
  element.textContent = text;
  element.className = `msg ${kind}`.trim();
}

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatDuration(ms) {
  const total = Math.floor(ms / 1000);
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
}

function formatSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function formatDate(iso) {
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

function nowTitle() {
  const d = new Date();
  return `Recording ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
}

function elapsedMs() {
  if (rec.state === 'idle' || !rec.startedAt) return rec.durationMs;
  const now = rec.state === 'paused' ? rec.pausedAt : performance.now();
  return Math.max(0, now - rec.startedAt - rec.pausedMs);
}

// ---------- navigation ----------

function showView(name) {
  // The detail page belongs to My Recordings in the sidebar.
  const navName = name === 'detail' ? 'library' : name;
  document.querySelectorAll('nav [data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === navName));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  if (name !== 'detail') $('#detail-video').pause();
  if (name === 'library') loadLibrary();
  if (name === 'storage') loadStorage();
}

// ---------- recording detail: Overview / Analysis / Documentation ----------

let currentDetail = null;

function openDetail(r) {
  currentDetail = r;
  $('#detail-video').src = r.fileUrl;
  $('#detail-msg').textContent = '';

  const chips = $('#detail-meta');
  chips.replaceChildren(
    el('span', 'chip', formatDuration(r.durationMs)),
    el('span', 'chip', formatSize(r.sizeBytes)),
    el('span', 'chip', r.format.toUpperCase()),
  );
  if (r.resolution) chips.append(el('span', 'chip', r.resolution));

  const actions = $('#detail-actions');
  actions.replaceChildren(
    makeActionButton('Rename', () => renameRecording(r)),
    makeActionButton('Download copy', () => exportRecording(r)),
    makeActionButton('Show in folder', () => api.library.reveal(r.id)),
    makeActionButton('Delete', () => deleteRecording(r), { danger: true }),
  );

  setupTrim(r);
  selectTab('overview');
  showView('detail');
}

function selectTab(name) {
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('#tab-overview').classList.toggle('hidden', name !== 'overview');
  $('#tab-analysis').classList.toggle('hidden', name !== 'analysis');
  $('#tab-docs').classList.toggle('hidden', name !== 'docs');
  paintDetailHero(name);
  if (name === 'docs') loadGuide(currentDetail);
}

// The detail hero follows the open tab: recording on Overview, the feature on Analysis and Documentation.
const detailTextDefault = $('#detail-text').innerHTML;
const DETAIL_HERO = {
  analysis: {
    eyebrow: 'Analysis',
    title: 'Analyse this recording',
    text: 'Analysis is not available yet.',
    img: 'assets/heroes/analysis.webp',
    alt: 'A presenter holding a magnifying glass',
    statLabel: 'Status',
    stat: 'Coming soon',
  },
  docs: {
    eyebrow: 'Documentation',
    title: 'Create a guide',
    text: 'Edit each step, then export. Everything stays on this computer.',
    img: 'assets/heroes/documentation.webp',
    alt: 'A presenter holding a clipboard and pen',
    statLabel: 'Steps',
    stat: '…',
  },
};

function paintDetailHero(name) {
  const img = $('#detail-hero-img');
  // One watermark word per tab: LIBRARY on Overview, ANALYSE and DOCS on the other two.
  document.querySelector('#view-detail .hero-word').textContent = name === 'analysis' ? 'ANALYSE' : name === 'docs' ? 'DOCS' : 'LIBRARY';
  const copy = DETAIL_HERO[name];
  if (copy) {
    $('#detail-eyebrow').textContent = copy.eyebrow;
    $('#detail-title').textContent = copy.title;
    $('#detail-text').textContent = copy.text;
    $('#detail-stat-label').textContent = copy.statLabel;
    $('#detail-stat').textContent = copy.stat;
    img.src = copy.img;
    img.alt = copy.alt;
    return;
  }
  // Overview: the recording itself.
  $('#detail-eyebrow').textContent = 'Recording';
  $('#detail-title').textContent = currentDetail ? currentDetail.title : '';
  $('#detail-text').innerHTML = detailTextDefault;
  $('#detail-date').textContent = currentDetail ? formatDate(currentDetail.createdAt) : '';
  $('#detail-stat-label').textContent = 'Length';
  $('#detail-stat').textContent = currentDetail ? formatDuration(currentDetail.durationMs) : '00:00:00';
  img.src = 'assets/heroes/my-recordings.webp';
  img.alt = 'A presenter holding a tablet showing video thumbnails';
}

// Hero buttons: navigation and the storage folder.
document.querySelectorAll('[data-view-go]').forEach((button) => {
  button.addEventListener('click', () => showView(button.dataset.viewGo));
});
$('#hero-open-folder').addEventListener('click', () => {
  if (storagePath) api.storage.openFolder(storagePath);
});

document.querySelectorAll('.tabs [data-tab]').forEach((button) => {
  button.addEventListener('click', () => selectTab(button.dataset.tab));
});
$('#detail-back').addEventListener('click', () => showView('library'));

// "Notify me" only records the request on this computer. The app sends no notifications yet.
const NOTIFY_KEY = 'sr-notify';
function notifyState() {
  try { return JSON.parse(localStorage.getItem(NOTIFY_KEY)) || {}; } catch { return {}; }
}
function renderNotifyButtons() {
  const state = notifyState();
  document.querySelectorAll('[data-notify]').forEach((b) => {
    const on = Boolean(state[b.dataset.notify]);
    b.textContent = on ? 'On your list' : 'Notify me';
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
document.querySelectorAll('[data-notify]').forEach((button) => {
  button.addEventListener('click', () => {
    const state = notifyState();
    state[button.dataset.notify] = !state[button.dataset.notify];
    localStorage.setItem(NOTIFY_KEY, JSON.stringify(state));
    renderNotifyButtons();
  });
});
renderNotifyButtons();

// ---------- storage path in the sidebar footer ----------

let storagePath = '';

// Keeps the start and end of a path: C:\Users\welcome\...\ScreenRecorder
function middleTruncate(text, max = 34) {
  if (text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.5);
  const tail = keep - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

function setStoragePath(path) {
  storagePath = path || '';
  const span = $('#storage-hint');
  span.textContent = middleTruncate(storagePath);
  span.title = storagePath;
}

// Illustrations fade in once loaded (lazy-loaded by the browser).
document.querySelectorAll('img.illus').forEach((img) => {
  const show = () => img.classList.add('loaded');
  if (img.complete && img.naturalWidth > 0) show();
  else img.addEventListener('load', show, { once: true });
});

$('#storage-open').addEventListener('click', () => {
  if (storagePath) api.storage.openFolder(storagePath);
});

document.querySelectorAll('nav [data-view]').forEach((button) => {
  button.addEventListener('click', () => showView(button.dataset.view));
});

// ---------- recording ----------

// Thumbnails of the screens and windows found by the last list, keyed by source id.
const sourceThumbs = new Map();

async function loadSources() {
  const select = $('#source');
  const grid = $('#source-grid');
  const previous = select.value;
  try {
    const sources = await api.listSources();
    select.replaceChildren();
    grid.replaceChildren();
    sourceThumbs.clear();
    for (const source of sources) {
      const option = el('option', '', `${source.kind === 'screen' ? 'Screen' : 'Window'}: ${source.name}`);
      option.value = source.id;
      select.append(option);

      if (source.thumbnail) sourceThumbs.set(source.id, source.thumbnail);
      const tile = el('button', 'source-tile');
      tile.type = 'button';
      tile.setAttribute('role', 'radio');
      tile.dataset.id = source.id;
      const frame = el('span', 'source-frame');
      if (source.thumbnail) {
        const img = el('img');
        img.src = source.thumbnail;
        img.alt = '';
        frame.append(img);
      }
      tile.append(frame, el('span', 'source-name', source.name));
      tile.title = `${source.kind === 'screen' ? 'Screen' : 'Window'}: ${source.name}`;
      tile.addEventListener('click', () => chooseSource(source.id));
      grid.append(tile);
    }
    if (previous && sources.some((s) => s.id === previous)) select.value = previous;
    else if (sources.length) select.value = sources[0].id;
    paintSources();
    if (!sources.length) say($('#record-msg'), 'No screens or windows found. Click Refresh.', 'warn');
  } catch (err) {
    say($('#record-msg'), `Could not list screens and windows: ${err.message}`, 'error');
  }
}

function chooseSource(id) {
  if (rec.state !== 'idle') return;
  $('#source').value = id;
  if (!id.startsWith('screen:')) rec.crop = null; // an area only applies to a screen
  paintSources();
}

// Area button: picks a rectangle on the chosen screen, or clears it when one is set.
async function onAreaButton() {
  if (rec.state !== 'idle') return;
  const msg = $('#record-msg');
  if (rec.crop) {
    rec.crop = null;
    paintArea();
    return;
  }
  const sourceId = $('#source').value;
  if (!sourceId.startsWith('screen:')) return;
  try {
    const r = await api.selectArea(sourceId);
    if (r && r.w > 0 && r.h > 0) rec.crop = r;
    paintArea();
  } catch (err) {
    say(msg, `Could not select an area: ${err.message}`, 'error');
  }
}

function paintArea() {
  const btn = $('#btn-area');
  const label = $('#area-label');
  const onScreen = $('#source').value.startsWith('screen:');
  btn.textContent = rec.crop ? 'Clear area' : 'Select area';
  btn.disabled = rec.state !== 'idle' || !onScreen;
  if (!onScreen) {
    label.textContent = 'Area works on a whole screen only';
  } else if (rec.crop) {
    label.textContent = `Area: ${Math.round(rec.crop.w * 100)}% × ${Math.round(rec.crop.h * 100)}% of screen`;
  } else {
    label.textContent = 'Whole screen';
  }
}

// Marks the selected tile and shows its thumbnail as a still preview.
function paintSources() {
  const selected = $('#source').value;
  document.querySelectorAll('#source-grid .source-tile').forEach((tile) => {
    const on = tile.dataset.id === selected;
    tile.classList.toggle('on', on);
    tile.setAttribute('aria-checked', String(on));
  });
  paintPreview();
}

// Shows the still of the selected source while idle; the live video replaces it during recording.
function paintPreview() {
  const still = $('#preview-still');
  const selected = $('#source').value;
  const idle = rec.state === 'idle';
  const url = idle && selected ? sourceThumbs.get(selected) : null;
  if (url) {
    still.src = url;
    still.classList.remove('hidden');
    $('#preview-empty').classList.add('hidden');
  } else {
    still.removeAttribute('src');
    still.classList.add('hidden');
    $('#preview-empty').classList.toggle('hidden', rec.state === 'recording' || rec.state === 'paused');
  }
}

// Quality segmented control mirrors the hidden select.
function paintQuality() {
  const value = $('#quality').value;
  document.querySelectorAll('#rec-quality button').forEach((b) => {
    const on = b.dataset.value === value;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
}

document.querySelectorAll('#rec-quality button').forEach((button) => {
  button.addEventListener('click', () => {
    if (rec.state !== 'idle') return;
    $('#quality').value = button.dataset.value;
    paintQuality();
  });
});
$('#source').addEventListener('change', paintSources);

// ---------- microphone level meter (idle only; stops when recording starts) ----------

let micMeter = null; // { stream, ctx, raf }

function startMicMeter() {
  if (micMeter) return;
  const row = $('#mic-meter-row');
  row.classList.remove('hidden');
  navigator.mediaDevices.getUserMedia({ audio: true, video: false }).then((stream) => {
    if (!$('#mic').checked || rec.state !== 'idle') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const bar = $('#mic-level');
    const meter = { stream, ctx, raf: 0 };
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      bar.style.width = `${Math.min(100, Math.round((peak / 128) * 160))}%`;
      meter.raf = requestAnimationFrame(tick);
    };
    micMeter = meter;
    tick();
  }).catch(() => {
    row.classList.add('hidden');
    $('#mic').checked = false;
    say($('#record-msg'), 'Microphone unavailable.', 'warn');
  });
}

function stopMicMeter() {
  if (!micMeter) return;
  cancelAnimationFrame(micMeter.raf);
  micMeter.stream.getTracks().forEach((t) => t.stop());
  micMeter.ctx.close().catch(() => {});
  micMeter = null;
  $('#mic-level').style.width = '0%';
}

function syncMicMeter() {
  if ($('#mic').checked && rec.state === 'idle') startMicMeter();
  else {
    stopMicMeter();
    $('#mic-meter-row').classList.add('hidden');
  }
}

$('#mic').addEventListener('change', syncMicMeter);

function updateTimer() {
  $('#timer').textContent = formatDuration(elapsedMs());
  reportControl();
}

// Message shown in the side panel (for example "Saved").
let controlMessage = '';

// Keeps the side control panel in step with the recording.
function reportControl() {
  api.reportControl({
    state: rec.state,
    elapsedMs: elapsedMs(),
    message: controlMessage,
    settings: {
      quality: $('#quality').value,
      mic: $('#mic').checked,
      sysaudio: $('#sysaudio').checked,
      webcam: $('#webcam').checked,
      stepmode: $('#stepmode').checked,
    },
  });
}

function updateControls() {
  reportControl();
  const label = { idle: 'Idle', recording: 'Recording', paused: 'Paused', saving: 'Saving' }[rec.state];
  const state = $('#rec-state');
  state.textContent = label;
  state.className = `state ${rec.state === 'recording' ? 'recording' : rec.state === 'paused' ? 'paused' : rec.state === 'saving' ? 'saving' : 'idle'}`;

  const live = rec.state === 'recording' || rec.state === 'paused';
  $('#timer').classList.toggle('live', rec.state === 'recording');
  // Start is the main action while idle; Pause, Stop and Screenshot appear only while live.
  paintArea();
  $('#btn-start').classList.toggle('hidden', rec.state !== 'idle');
  $('#btn-start').disabled = rec.state !== 'idle';
  $('#btn-pause').classList.toggle('hidden', !live);
  $('#btn-pause').disabled = !live;
  $('#btn-pause').textContent = rec.state === 'paused' ? 'Resume' : 'Pause';
  $('#btn-stop').classList.toggle('hidden', !live);
  $('#btn-stop').disabled = !live;
  $('#btn-shot').classList.toggle('hidden', !live);
  $('#btn-shot').disabled = !live;
  $('#btn-retry').classList.toggle('hidden', !pendingSave);
  paintPreview();
  paintQuality();
  syncMicMeter();
  $('#source').disabled = rec.state !== 'idle';
  $('#quality').disabled = rec.state !== 'idle';
  $('#mic').disabled = rec.state !== 'idle';
  $('#sysaudio').disabled = rec.state !== 'idle';
  $('#stepmode').disabled = rec.state !== 'idle';
  $('#storage-change').disabled = rec.state !== 'idle';
  $('#storage-reset').disabled = rec.state !== 'idle';
}

// Draws the screen with a round webcam bubble in the bottom-right corner, at the recording's size.
// Returns a video track for MediaRecorder and a stop() that releases the canvas and timers.
function startWebcamCompositor(screenTrack, camStream, res) {
  const screenVideo = document.createElement('video');
  screenVideo.muted = true;
  screenVideo.srcObject = new MediaStream([screenTrack]);
  const camVideo = document.createElement('video');
  camVideo.muted = true;
  camVideo.srcObject = camStream;
  screenVideo.play().catch(() => {});
  camVideo.play().catch(() => {});

  const canvas = document.createElement('canvas');
  canvas.width = res.width;
  canvas.height = res.height;
  const ctx = canvas.getContext('2d');
  const size = Math.round(canvas.height * 0.22);
  const margin = Math.round(canvas.height * 0.03);
  const cx = canvas.width - margin - size / 2;
  const cy = canvas.height - margin - size / 2;

  const timer = setInterval(() => {
    if (screenVideo.readyState >= 2) ctx.drawImage(screenVideo, 0, 0, canvas.width, canvas.height);
    else {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    if (camVideo.readyState >= 2 && camVideo.videoWidth) {
      const vw = camVideo.videoWidth;
      const vh = camVideo.videoHeight;
      const scale = Math.max(size / vw, size / vh); // cover the circle
      const dw = vw * scale;
      const dh = vh * scale;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
      ctx.clip();
      ctx.drawImage(camVideo, cx - dw / 2, cy - dh / 2, dw, dh);
      ctx.restore();
      ctx.lineWidth = Math.max(3, Math.round(canvas.height * 0.005));
      ctx.strokeStyle = '#ff7a3d';
      ctx.beginPath();
      ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }, 1000 / 30);

  const track = canvas.captureStream(30).getVideoTracks()[0];
  return {
    track,
    stop() {
      clearInterval(timer);
      screenVideo.srcObject = null;
      camVideo.srcObject = null;
      track.stop();
    },
  };
}

function releaseCapture() {
  if (rec.compositor) {
    rec.compositor.stop();
    rec.compositor = null;
  }
  clearInterval(rec.tick);
  rec.tick = null;
  rec.streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
  if (rec.audioCtx) rec.audioCtx.close().catch(() => {});
  $('#preview').srcObject = null;
  $('#preview-empty').classList.remove('hidden');
  rec.streams = [];
  rec.audioCtx = null;
  rec.recorder = null;
  rec.startedAt = 0;
  rec.pausedAt = 0;
  rec.pausedMs = 0;
  rec.state = 'idle';
  api.setRecordingState(false);
  updateControls();
}

async function startRecording() {
  if (rec.state !== 'idle') return;
  stopMicMeter(); // the recording opens its own microphone stream
  const msg = $('#record-msg');
  const sourceId = $('#source').value;
  if (!sourceId) {
    say(msg, 'Choose a screen or window first.', 'error');
    return;
  }

  // Hide the app so it is never in the recording; the side panel takes over the controls.
  controlMessage = '';
  await api.setMainVisible(false);
  await new Promise((resolve) => setTimeout(resolve, 350));

  const quality = $('#quality').value;
  const res = RESOLUTIONS[quality];
  const wantSystem = $('#sysaudio').checked;
  const wantMic = $('#mic').checked;

  const streams = []; // every capture stream acquired so far, so a failure can release them
  try {
    // The main process answers with the chosen source (and loopback audio when System audio is ticked).
    await api.prepareCapture({ sourceId, systemAudio: wantSystem });
    const display = await navigator.mediaDevices.getDisplayMedia({
      video: { width: res.width, height: res.height, frameRate: 30 },
      audio: wantSystem,
    });
    streams.push(display);
    const audioTracks = [...display.getAudioTracks()];

    if (wantMic) {
      try {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        streams.push(mic);
        audioTracks.push(...mic.getAudioTracks());
      } catch {
        say(msg, 'Microphone unavailable; recording without it.', 'warn');
      }
    }

    const videoTrack = display.getVideoTracks()[0];
    let outputVideo = videoTrack;
    if ($('#webcam').checked) {
      try {
        const cam = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
        streams.push(cam);
        rec.compositor = startWebcamCompositor(videoTrack, cam, res);
        outputVideo = rec.compositor.track;
      } catch {
        say(msg, 'Webcam unavailable; recording without the bubble.', 'warn');
      }
    }
    const output = new MediaStream([outputVideo]);
    const session = crypto.randomUUID();
    rec.steps = false;
    if ($('#stepmode').checked) {
      try {
        await api.steps.start(session);
        rec.steps = true;
      } catch (err) {
        say(msg, `Step mode could not start, so no steps will be saved: ${err.message}`, 'warn');
        controlMessage = 'Step mode unavailable';
      }
    }
    if (audioTracks.length === 1) {
      output.addTrack(audioTracks[0]);
    } else if (audioTracks.length > 1) {
      // MediaRecorder keeps only one audio track, so mix system audio and microphone.
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      for (const track of audioTracks) ctx.createMediaStreamSource(new MediaStream([track])).connect(dest);
      output.addTrack(dest.stream.getAudioTracks()[0]);
      rec.audioCtx = ctx;
    }

    const mimeType = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
      .find((type) => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(output, { mimeType, videoBitsPerSecond: res.bitrate });

    rec.chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) rec.chunks.push(event.data);
    };
    recorder.onstop = () => finalizeRecording();
    recorder.onerror = (event) => say(msg, `Recording error: ${event.error?.message || 'unknown'}`, 'error');

    rec.streams = streams;
    rec.recorder = recorder;
    rec.resolution = quality;
    rec.session = session;
    rec.sourceName = $('#source option:checked')?.textContent || '';
    rec.durationMs = 0;

    // If the shared screen or window closes, stop and save automatically.
    videoTrack.addEventListener('ended', () => {
      if (rec.state === 'recording' || rec.state === 'paused') stopRecording();
    });

    $('#preview').srcObject = new MediaStream([videoTrack]);
    $('#preview-empty').classList.add('hidden');
    $('#preview').play().catch(() => {});

    recorder.start(1000);
    if (rec.steps) api.steps.begin();
    rec.startedAt = performance.now();
    rec.pausedMs = 0;
    rec.state = 'recording';
    rec.tick = setInterval(updateTimer, 250);
    api.setRecordingState(true);
    updateControls();
    updateTimer();
    if (wantSystem && display.getAudioTracks().length === 0) {
      say(msg, 'Recording, but system audio is not available from this source, so the video has no system sound.', 'warn');
    } else {
      say(msg, 'Recording. Stop saves the video to My Recordings.', 'ok');
    }
  } catch (err) {
    streams.forEach((stream) => stream.getTracks().forEach((track) => track.stop()));
    if (rec.compositor) {
      rec.compositor.stop();
      rec.compositor = null;
    }
    if (rec.audioCtx) rec.audioCtx.close().catch(() => {});
    rec.audioCtx = null;
    releaseCapture();
    say(msg, `Could not start recording: ${err.message}`, 'error');
    api.steps.stop();
    api.setMainVisible(true); // show the app again so the error can be seen
  }
}

function togglePause() {
  if (rec.state === 'recording') {
    rec.recorder.pause();
    if (rec.steps) api.steps.pause();
    rec.pausedAt = performance.now();
    rec.state = 'paused';
    say($('#record-msg'), 'Paused.', 'warn');
  } else if (rec.state === 'paused') {
    rec.recorder.resume();
    if (rec.steps) api.steps.resume();
    rec.pausedMs += performance.now() - rec.pausedAt;
    rec.state = 'recording';
    say($('#record-msg'), 'Recording.', 'ok');
  }
  updateControls();
  updateTimer();
}

function stopRecording() {
  if (rec.state !== 'recording' && rec.state !== 'paused') return;
  rec.durationMs = elapsedMs();
  clearInterval(rec.tick);
  rec.tick = null;
  rec.state = 'saving';
  updateControls();
  if (rec.recorder && rec.recorder.state !== 'inactive') rec.recorder.stop(); // fires onstop -> finalizeRecording
}

async function finalizeRecording() {
  const payload = {
    title: nowTitle(),
    durationMs: rec.durationMs,
    resolution: rec.resolution,
    sourceName: rec.sourceName,
    session: rec.session,
    crop: rec.crop,
    stepMode: rec.steps,
  };
  const blob = new Blob(rec.chunks, { type: 'video/webm' });
  rec.chunks = [];
  releaseCapture();
  $('#timer').textContent = formatDuration(payload.durationMs);
  // Wait for the last step picture, so every step is linked to this recording.
  await api.steps.stop().catch(() => {});

  try {
    payload.data = await blob.arrayBuffer();
  } catch (err) {
    say($('#record-msg'), `Could not read the recording: ${err.message}`, 'error');
    return;
  }
  await trySave(payload);
}

async function trySave(payload) {
  const msg = $('#record-msg');
  say(msg, 'Saving to your computer…', '');
  try {
    const result = await api.saveRecording(payload);
    pendingSave = null;
    const r = result.recording;
    const text = result.converting
      ? `Saved "${r.title}" in My Recordings. Converting to MP4 in the background.`
      : `Saved "${r.title}" as ${r.format.toUpperCase()} in My Recordings.`;
    const note = payload.stepMode && !r.stepCount ? ' Step mode captured no clicks (clicks inside Stepcast do not count).' : '';
    say(msg, `${text}${note}${result.warning ? ` ${result.warning}` : ''}`, result.warning || note ? 'warn' : 'ok');
    controlMessage = r.stepCount ? `Saved with ${r.stepCount} step${r.stepCount === 1 ? '' : 's'}` : payload.stepMode ? 'Saved. No clicks captured' : 'Saved to My Recordings';
    reportControl();
    api.notifyRecordingSaved();
  } catch (err) {
    pendingSave = payload; // keep the data so it can be saved again
    say(msg, `Save failed: ${err.message}. Click Retry save.`, 'error');
  }
  updateControls();
}

async function takeScreenshot() {
  const video = $('#preview');
  if (!rec.session || !video.videoWidth) {
    say($('#record-msg'), 'Screenshots need an active recording.', 'error');
    return;
  }
  // Note the moment and session before encoding, so a stop pressed right afterwards cannot detach the shot.
  const session = rec.session;
  const takenAtMs = Math.round(elapsedMs());
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  // toDataURL, not toBlob: toBlob is delayed by seconds while the app window is hidden.
  const data = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), (c) => c.charCodeAt(0)).buffer;
  try {
    await api.saveScreenshot({ data, session, takenAtMs });
    say($('#record-msg'), `Screenshot saved at ${formatDuration(takenAtMs)}.`, 'ok');
  } catch (err) {
    say($('#record-msg'), `Screenshot failed: ${err.message}`, 'error');
  }
}

$('#btn-start').addEventListener('click', startRecording);
$('#btn-area').addEventListener('click', onAreaButton);
$('#btn-pause').addEventListener('click', togglePause);
$('#btn-stop').addEventListener('click', stopRecording);
$('#btn-shot').addEventListener('click', takeScreenshot);
$('#btn-retry').addEventListener('click', () => {
  if (pendingSave) trySave(pendingSave);
});
$('#refresh-sources').addEventListener('click', loadSources);
// Buttons on the side control panel.
api.onControlAction((action) => {
  if (action === 'settings') {
    showView('settings');
  } else if (action === 'start') {
    if (rec.state === 'idle') startRecording();
  } else if (action === 'pause') {
    togglePause();
  } else if (action === 'shot') {
    takeScreenshot();
  } else if (action === 'stop') {
    stopRecording();
  }
});
$('#btn-hide').addEventListener('click', () => api.setMainVisible(false));
// Quick settings changed in the side panel: click the same controls the form uses.
api.onControlSet(({ key, value }) => {
  if (rec.state !== 'idle') return;
  if (key === 'quality') {
    document.querySelector(`#rec-quality button[data-value="${value}"]`)?.click();
  } else {
    const box = $({ mic: '#mic', sysaudio: '#sysaudio', webcam: '#webcam', stepmode: '#stepmode' }[key]);
    if (box.checked !== Boolean(value)) box.click();
  }
  reportControl();
});
// Keep the panel in step when the form changes.
['#mic', '#sysaudio', '#webcam', '#stepmode'].forEach((id) => $(id).addEventListener('change', reportControl));
$('#rec-quality').addEventListener('click', () => setTimeout(reportControl, 0));
api.onStopRequest(() => {
  // Main asked us to save before quitting. If nothing is running, report success right away.
  if (rec.state === 'recording' || rec.state === 'paused') stopRecording();
  else api.notifyRecordingSaved();
});

// ---------- library ----------

let searchTimer = null;

// Creates a GIF next to the recording (first 60 seconds). Shows progress in the library message bar.
async function makeGif(r) {
  const msg = $('#library-msg');
  say(msg, `Making a GIF from "${r.title}"… this can take a few minutes.`, '');
  try {
    const result = await api.library.gif(r.id);
    say(msg, `GIF saved: ${result.gifPath}`, 'ok');
  } catch (err) {
    say(msg, `GIF failed: ${err.message}`, 'error');
  }
}

function makeActionButton(label, action, { disabled = false, danger = false, primary = false } = {}) {
  const button = el('button', danger ? 'danger' : primary ? 'primary' : '', label);
  button.disabled = disabled;
  button.addEventListener('click', () => {
    Promise.resolve()
      .then(action)
      .catch((err) => {
        say($('#library-msg'), err.message || String(err), 'error');
        $('#library-msg').scrollIntoView({ block: 'nearest' });
      });
  });
  return button;
}

function renderRecording(r) {
  const card = el('article', 'card rec');

  const thumb = el('div', 'thumb');
  if (r.thumbnailUrl) {
    const img = el('img');
    img.src = r.thumbnailUrl;
    img.alt = '';
    thumb.append(img);
  } else {
    thumb.textContent = r.format.toUpperCase();
  }
  if (r.durationMs) thumb.append(el('span', 'thumb-badge', formatDuration(r.durationMs)));

  const body = el('div', 'rec-body');
  body.append(el('h3', '', r.title));
  const chips = el('div', 'chips');
  chips.append(
    el('span', 'chip', formatDate(r.createdAt)),
    el('span', 'chip', formatSize(r.sizeBytes)),
    el('span', 'chip', r.format.toUpperCase()),
  );
  if (r.resolution) chips.append(el('span', 'chip', r.resolution));
  if (r.stepCount) chips.append(el('span', 'chip', `${r.stepCount} step${r.stepCount === 1 ? '' : 's'}`));
  if (r.screenshotCount) chips.append(el('span', 'chip', `${r.screenshotCount} screenshot${r.screenshotCount === 1 ? '' : 's'}`));
  body.append(chips);
  if (!r.exists) body.append(el('p', 'warn', 'Video file missing. Not counted in totals. Remove it from the library to clear it.'));

  const actions = el('div', 'actions');
  actions.append(
    makeActionButton('Open', () => openDetail(r), { disabled: !r.exists, primary: true }),
    makeActionButton('Create guide', () => { openDetail(r); selectTab('docs'); }, { disabled: !r.exists }),
    makeActionButton('Trim', () => { openDetail(r); $('#trim-card').scrollIntoView({ block: 'end' }); }, { disabled: !r.exists }),
    makeActionButton('Rename', () => renameRecording(r), { disabled: !r.exists }),
    makeActionButton('Download copy', () => exportRecording(r), { disabled: !r.exists }),
    makeActionButton('GIF', () => makeGif(r), { disabled: !r.exists }),
    makeActionButton('Show in folder', () => api.library.reveal(r.id), { disabled: !r.exists }),
    r.exists
      ? makeActionButton('Delete', () => deleteRecording(r), { danger: true })
      : makeActionButton('Remove from library', () => forgetRecording(r), { danger: true }),
  );
  body.append(actions);

  card.append(thumb, body);
  return card;
}

// Date filter for the library list: all, today, or the last seven days.
let libFilter = 'all';

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function matchesFilter(r, filter) {
  if (filter === 'all') return true;
  const created = new Date(r.createdAt).getTime();
  const now = new Date();
  if (filter === 'today') return created >= startOfDay(now);
  return created >= startOfDay(now) - 6 * 24 * 60 * 60 * 1000;
}

function paintLibFilter() {
  document.querySelectorAll('#lib-filter button').forEach((b) => {
    const on = b.dataset.value === libFilter;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
}

async function loadLibrary() {
  const list = $('#library-list');
  const empty = $('#library-empty');
  const query = $('#search').value.trim().toLowerCase();
  try {
    // Stats cover every recording; the list applies search, date filter and sort.
    const all = await api.library.list('');
    // Counts and sizes come from the shared summary (missing files excluded), the same one Storage uses.
    const totals = await api.library.summary();
    $('#lib-total').textContent = String(totals.count);
    $('#lib-size').textContent = formatSize(totals.sizeBytes);
    $('#lib-longest').textContent = formatDuration(totals.longestMs);

    const newestFirst = $('#sort').value !== 'oldest';
    const items = all
      .filter((r) => !query || r.title.toLowerCase().includes(query))
      .filter((r) => matchesFilter(r, libFilter))
      .sort((a, b) => (newestFirst ? -1 : 1) * (new Date(a.createdAt) - new Date(b.createdAt)));

    list.replaceChildren(...items.map(renderRecording));
    paintLibFilter();
    $('#library-empty-text').textContent = all.length && (query || libFilter !== 'all')
      ? 'No recordings match this filter.'
      : 'Your recordings appear here after you stop one.';
    empty.classList.toggle('hidden', all.length > 0);
    list.classList.toggle('hidden', all.length === 0);
    say($('#library-msg'), '');
  } catch (err) {
    say($('#library-msg'), `Could not load recordings: ${err.message}`, 'error');
  }
}

document.querySelectorAll('#lib-filter button').forEach((button) => {
  button.addEventListener('click', () => {
    libFilter = button.dataset.value;
    loadLibrary();
  });
});
$('#sort').addEventListener('change', loadLibrary);
$('#empty-start').addEventListener('click', () => showView('record'));

function playRecording(r) {
  const player = $('#player');
  const video = $('#player-video');
  $('#player-title').textContent = r.title;
  video.src = r.fileUrl;
  player.showModal();
  video.play().catch(() => {});
}

function closePlayer() {
  const video = $('#player-video');
  video.pause();
  video.removeAttribute('src');
  video.load();
  $('#player').close();
}

$('#player-close').addEventListener('click', closePlayer);
$('#player').addEventListener('close', () => {
  const video = $('#player-video');
  video.pause();
  video.removeAttribute('src');
  video.load();
});

async function renameRecording(r) {
  const dialog = $('#rename-dialog');
  const input = $('#rename-input');
  input.value = r.title;
  dialog.showModal();
  input.select();
  const confirmed = await new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'save'), { once: true });
  });
  const title = input.value.trim();
  if (!confirmed || !title || title === r.title) return;
  await api.library.rename(r.id, title);
  say($('#library-msg'), `Renamed to "${title}".`, 'ok');
  loadLibrary();
}

async function exportRecording(r) {
  const result = await api.library.exportCopy(r.id);
  if (result.saved) say($('#library-msg'), `Copy saved to ${result.filePath}`, 'ok');
}

async function deleteRecording(r) {
  const ok = confirm(`Delete "${r.title}"?\n\nThe video moves to the Trash folder. Nothing is erased automatically; empty Trash yourself when you're sure.`);
  if (!ok) return;
  const result = await api.library.remove(r.id);
  const where = result.movedTo.length ? ' Files moved to Trash.' : ' No file was found, so only the entry was removed.';
  say($('#library-msg'), `Deleted "${r.title}".${where}`, 'ok');
  loadLibrary();
}

// Catalog only: the entry is removed, and no file is touched (the video is already missing).
async function forgetRecording(r) {
  const ok = confirm(`Remove "${r.title}" from the library?\n\nIts video file is already missing, so only the library entry is removed. No files are deleted.`);
  if (!ok) return;
  try {
    await api.library.forget(r.id);
    await loadLibrary();
    say($('#library-msg'), `Removed "${r.title}" from the library.`, 'ok');
  } catch (err) {
    say($('#library-msg'), `Could not remove: ${err.message}`, 'error');
  }
}

$('#search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadLibrary, 200);
});
// Refresh re-checks the catalog against the disk, then reloads the list.
async function refreshLibrary() {
  try {
    const result = await api.library.refresh();
    await loadLibrary();
    if (result.missingCount) {
      say($('#library-msg'), `${result.missingCount} recording${result.missingCount === 1 ? ' has' : 's have'} a missing video file. Use "Remove from library" to clear ${result.missingCount === 1 ? 'it' : 'them'}.`, 'warn');
    } else {
      say($('#library-msg'), 'Library checked. All video files are present.', 'ok');
    }
  } catch (err) {
    say($('#library-msg'), `Could not refresh: ${err.message}`, 'error');
  }
}

$('#reload').addEventListener('click', refreshLibrary);

// ---------- storage management ----------

async function loadStorage() {
  const info = await api.storage.info();
  $('#storage-root').textContent = info.root;
  const missing = info.missingCount ? ` · ${info.missingCount} missing video file${info.missingCount === 1 ? '' : 's'} not counted` : '';
  $('#storage-totals').textContent = `${info.recordingCount} recording${info.recordingCount === 1 ? '' : 's'} · ${info.screenshotCount} screenshot${info.screenshotCount === 1 ? '' : 's'}${missing}`;
  // Same counts and size as My Recordings (shared summary).
  $('#stat-recordings').textContent = String(info.totals.count);
  $('#stat-screenshots').textContent = String(info.screenshotCount);
  $('#stat-size').textContent = formatSize(info.totals.sizeBytes);
  $('#storage-empty').classList.toggle('hidden', info.recordingCount > 0);

  const labels = {
    recordings: 'Recordings',
    thumbnails: 'Recordings / Thumbnails',
    screenshots: 'Screenshots',
    documentation: 'Documentation',
    trash: 'Trash (not emptied automatically)',
  };
  const rows = info.folders.map((folder) => {
    const tr = el('tr');
    tr.append(
      el('td', '', labels[folder.key] || folder.key),
      el('td', '', String(folder.files)),
      el('td', '', formatSize(folder.bytes)),
    );
    const td = el('td');
    td.append(makeActionButton('Open folder', () => api.storage.openFolder(folder.path)));
    tr.append(td);
    return tr;
  });
  $('#storage-table tbody').replaceChildren(...rows);
}

async function changeStorage(action) {
  const msg = $('#storage-msg');
  try {
    const result = await action();
    if (result.changed) {
      say(msg, `Storage is now ${result.root}. The library has been reloaded.`, 'ok');
      setStoragePath(result.root);
      loadStorage();
    }
  } catch (err) {
    say(msg, `Could not change the folder: ${err.message}`, 'error');
  }
}

$('#storage-change').addEventListener('click', () => {
  if (rec.state !== 'idle') return;
  changeStorage(() => api.storage.change());
});
$('#storage-reset').addEventListener('click', () => {
  if (rec.state !== 'idle') return;
  changeStorage(() => api.storage.reset());
});

// ---------- settings ----------

function applySettingsToForms(settings) {
  $('#quality').value = settings.quality;
  $('#hero-quality').textContent = settings.quality;
  $('#mic').checked = settings.mic;
  $('#sysaudio').checked = settings.systemAudio;
  document.querySelectorAll('#set-quality button').forEach((b) => {
    const on = b.dataset.value === settings.quality;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
  $('#set-mic').checked = settings.mic;
  $('#set-sys').checked = settings.systemAudio;
}

document.querySelectorAll('#set-quality button').forEach((button) => {
  button.addEventListener('click', () => {
    const s = loadSettings();
    s.quality = button.dataset.value;
    saveSettings(s);
    applySettingsToForms(s);
  });
});
$('#set-mic').addEventListener('change', (e) => {
  const s = loadSettings();
  s.mic = e.target.checked;
  saveSettings(s);
  applySettingsToForms(s);
});
$('#set-sys').addEventListener('change', (e) => {
  const s = loadSettings();
  s.systemAudio = e.target.checked;
  saveSettings(s);
  applySettingsToForms(s);
});

// ---------- start ----------

(async function init() {
  applySettingsToForms(loadSettings());
  const info = await api.appInfo();
  setStoragePath(info.storageRoot);
  if (info.storageWarning) say($('#storage-msg'), info.storageWarning, 'warn');
  if (!info.ffmpegAvailable) {
    say($('#record-msg'), 'FFmpeg is missing, so recordings will be saved as WebM.', 'warn');
  }
  showView('record');
  await loadSources();
  updateControls();
})();
