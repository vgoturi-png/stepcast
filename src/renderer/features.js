'use strict';

// Documentation editor and Trim on the recording page. Loaded after app.js and shares its helpers.

// ---------- guide editor ----------

let guideRecordingId = null;
let guideStepCount = 0;
const pendingEdits = new Map(); // key -> { timer, run }

// Saves shortly after typing stops; flushEdits() saves at once (before export or leaving).
function queueEdit(key, run) {
  clearTimeout(pendingEdits.get(key)?.timer);
  const entry = { run };
  entry.timer = setTimeout(() => runEdit(key), 500);
  pendingEdits.set(key, entry);
}

async function runEdit(key) {
  const entry = pendingEdits.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  pendingEdits.delete(key);
  try {
    await entry.run();
    say($('#guide-msg'), 'Changes saved.', 'ok');
  } catch (err) {
    say($('#guide-msg'), `Could not save your edit: ${err.message}`, 'error');
  }
}

const flushEdits = () => Promise.all([...pendingEdits.keys()].map(runEdit));

function guideFields() {
  return { title: $('#guide-title').value, objective: $('#guide-objective').value, prerequisites: $('#guide-prereq').value };
}

function numberSteps() {
  let n = 0;
  document.querySelectorAll('#guide-steps .guide-step').forEach((item) => {
    const on = item.querySelector('input[type="checkbox"]').checked;
    if (on) n += 1;
    item.classList.toggle('left-out', !on);
    item.querySelector('.guide-num').textContent = on ? String(n) : '–';
  });
  guideStepCount = n;
  document.querySelectorAll('#guide-exports button').forEach((b) => { b.disabled = n === 0; });
  if ($('#tab-btn-docs').classList.contains('on')) $('#detail-stat').textContent = String(n);
}

function renderStep(step) {
  const item = el('li', 'card guide-step');
  const num = el('span', 'guide-num');

  const body = el('div', 'guide-step-body');
  const caption = el('textarea');
  caption.rows = 2;
  caption.maxLength = 2000;
  caption.value = step.caption;
  caption.setAttribute('aria-label', 'Step text');
  caption.addEventListener('input', () => queueEdit(`step-${step.id}`, () => api.guide.updateStep(step.id, { caption: caption.value })));

  const row = el('div', 'guide-step-meta');
  const label = el('label', 'guide-include');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = step.included;
  box.addEventListener('change', () => {
    queueEdit(`include-${step.id}`, () => api.guide.updateStep(step.id, { included: box.checked }));
    numberSteps();
  });
  label.append(box, el('span', '', 'Include in guide'));
  row.append(el('span', 'caption', `At ${formatDuration(step.takenAtMs)}`), label);

  body.append(caption, row);
  if (step.imageUrl) {
    const img = el('img', 'guide-shot');
    img.src = step.imageUrl;
    img.alt = `Screenshot for the step: ${step.caption}`;
    img.loading = 'lazy';
    body.append(img);
  } else {
    body.append(el('p', 'caption', 'The picture file for this step is missing.'));
  }
  item.append(num, body);
  return item;
}

const NO_STEPS = {
  off: {
    title: 'No steps for this recording',
    text: 'Turn on Step mode before you record, and each click in another app becomes a step with a picture. Clicks inside Stepcast and its side panel do not count.',
  },
  on: {
    title: 'No clicks were captured',
    text: 'Step mode was on, but it saw no mouse clicks in other apps. Clicks inside Stepcast and its side panel do not count. Clicks sent by automation tools, or in apps run as administrator, may not be seen.',
  },
};

function paintGuide(data) {
  const empty = NO_STEPS[data.stepMode ? 'on' : 'off'];
  $('#guide-empty-title').textContent = empty.title;
  $('#guide-empty-text').textContent = empty.text;
  const has = data.steps.length > 0;
  $('#guide-editor').classList.toggle('hidden', !has);
  $('#guide-empty').classList.toggle('hidden', has);
  const fromShots = $('#guide-from-shots');
  fromShots.classList.toggle('hidden', data.screenshotCount === 0);
  fromShots.textContent = `Create guide from ${data.screenshotCount} screenshot${data.screenshotCount === 1 ? '' : 's'}`;
  $('#guide-title').value = data.guide.title;
  $('#guide-objective').value = data.guide.objective;
  $('#guide-prereq').value = data.guide.prerequisites;
  $('#guide-steps').replaceChildren(...data.steps.map(renderStep));
  numberSteps();
}

async function loadGuide(recording) {
  if (!recording) return;
  await flushEdits();
  guideRecordingId = recording.id;
  say($('#guide-msg'), '');
  $('#guide-reveal').classList.add('hidden');
  try {
    const data = await api.guide.get(recording.id);
    if (guideRecordingId === recording.id) paintGuide(data);
  } catch (err) {
    say($('#guide-msg'), `Could not load the guide: ${err.message}`, 'error');
  }
}

['#guide-title', '#guide-objective', '#guide-prereq'].forEach((id) => {
  $(id).addEventListener('input', () => {
    const recordingId = guideRecordingId;
    const fields = guideFields();
    queueEdit('guide', () => api.guide.save(recordingId, fields));
  });
});

$('#guide-from-shots').addEventListener('click', async () => {
  try {
    paintGuide(await api.guide.fromScreenshots(guideRecordingId));
  } catch (err) {
    say($('#guide-msg'), err.message, 'error');
  }
});

let exportedFile = '';
document.querySelectorAll('#guide-exports button').forEach((button) => {
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await flushEdits();
      say($('#guide-msg'), 'Exporting…');
      const result = await api.guide.export(guideRecordingId, button.dataset.format);
      exportedFile = result.filePath;
      say($('#guide-msg'), `Guide saved to ${exportedFile}`, 'ok');
      $('#guide-reveal').classList.remove('hidden');
    } catch (err) {
      say($('#guide-msg'), `Export failed: ${err.message}`, 'error');
    }
    button.disabled = guideStepCount === 0;
  });
});
$('#guide-reveal').addEventListener('click', () => api.guide.reveal(exportedFile));
window.addEventListener('beforeunload', () => { flushEdits(); });

// ---------- trim ----------

let trimRecording = null;

// "75.25" -> "1:15.3"
function formatClock(seconds) {
  const tenths = Math.round(Math.max(0, seconds) * 10);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const s = ((tenths % 600) / 10).toFixed(1).padStart(4, '0');
  return h ? `${h}:${pad(m)}:${s}` : `${m}:${s}`;
}

// Accepts seconds, m:ss or h:mm:ss. Returns NaN for anything else.
function parseClock(text) {
  const parts = text.trim().split(':');
  if (parts.length > 3 || !parts.every((p) => /^\d+(\.\d+)?$/.test(p))) return NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

function setupTrim(recording) {
  trimRecording = recording;
  $('#trim-start').value = formatClock(0);
  $('#trim-end').value = formatClock(recording.durationMs / 1000);
  $('#btn-trim').disabled = false;
  say($('#trim-msg'), '');
}

$('#trim-set-start').addEventListener('click', () => { $('#trim-start').value = formatClock($('#detail-video').currentTime); });
$('#trim-set-end').addEventListener('click', () => { $('#trim-end').value = formatClock($('#detail-video').currentTime); });

$('#btn-trim').addEventListener('click', async () => {
  const msg = $('#trim-msg');
  const start = parseClock($('#trim-start').value);
  const end = parseClock($('#trim-end').value);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    say(msg, 'Enter times like 0:05 or 1:23.5.', 'error');
    return;
  }
  const recording = trimRecording;
  $('#btn-trim').disabled = true;
  say(msg, 'Saving the trimmed copy…');
  try {
    const result = await api.library.trim(recording.id, start, end);
    const how = result.mode === 'copy'
      ? `Copied without re-encoding${start - result.start >= 0.1 ? `, so it starts at ${formatClock(result.start)}` : ''}.`
      : 'Re-encoded to start exactly where you chose.';
    if (trimRecording === recording) say(msg, `Saved "${result.recording.title}" in My Recordings. ${how} The original is unchanged.`, 'ok');
  } catch (err) {
    say(msg, `Trim failed: ${err.message}`, 'error');
  }
  $('#btn-trim').disabled = false;
});

// ---------- step mode feedback ----------

api.steps.onCount((count) => {
  const text = `${count} step${count === 1 ? '' : 's'} captured`;
  controlMessage = text;
  say($('#record-msg'), text, 'ok');
  reportControl();
});
