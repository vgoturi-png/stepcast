'use strict';

// Side control panel: shows the recording state, quick settings, and sends actions to the main app.
(() => {
  const $ = (id) => document.getElementById(id);
  const api = window.controlApi;
  const STATE_LABEL = { idle: 'Ready', recording: 'Recording', paused: 'Paused', saving: 'Saving' };

  function formatTime(ms) {
    const total = Math.floor(Math.max(0, ms) / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mmss = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return h > 0 ? `${h}:${mmss}` : mmss;
  }

  function show(id, on) {
    $(id).classList.toggle('hidden', !on);
  }

  function paintSettings(settings) {
    if (!settings) return;
    document.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('on', btn.dataset.quality === settings.quality);
    });
    $('t-mic').setAttribute('aria-pressed', String(Boolean(settings.mic)));
    $('t-sys').setAttribute('aria-pressed', String(Boolean(settings.sysaudio)));
    $('t-cam').setAttribute('aria-pressed', String(Boolean(settings.webcam)));
    $('t-steps').setAttribute('aria-pressed', String(Boolean(settings.stepmode)));
    const idle = settings.idle !== false;
    document.querySelectorAll('.seg-btn, .toggle').forEach((control) => {
      control.disabled = !idle;
    });
  }

  function render(info) {
    const state = info.state || 'idle';
    const live = state === 'recording' || state === 'paused';
    $('dot').className = `dot ${state === 'recording' ? 'recording' : state === 'paused' ? 'paused' : state === 'saving' ? 'saving' : ''}`;
    $('state').textContent = STATE_LABEL[state] || 'Ready';
    $('time').textContent = live ? formatTime(info.elapsedMs || 0) : '00:00';
    $('msg').textContent = info.message || '';
    $('pause-label').textContent = state === 'paused' ? 'Resume' : 'Pause';
    show('c-start', state === 'idle');
    show('c-pause', live);
    show('c-shot', live);
    show('c-stop', live);
    show('settings', state === 'idle');
    show('c-settings', state === 'idle');
    paintSettings({ ...info.settings, idle: state === 'idle' });
  }

  document.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => api.setting('quality', btn.dataset.quality));
  });
  $('t-mic').addEventListener('click', () => api.setting('mic', $('t-mic').getAttribute('aria-pressed') !== 'true'));
  $('t-sys').addEventListener('click', () => api.setting('sysaudio', $('t-sys').getAttribute('aria-pressed') !== 'true'));
  $('t-cam').addEventListener('click', () => api.setting('webcam', $('t-cam').getAttribute('aria-pressed') !== 'true'));

  $('t-steps').addEventListener('click', () => api.setting('stepmode', $('t-steps').getAttribute('aria-pressed') !== 'true'));

  $('c-start').addEventListener('click', () => api.action('start'));
  $('c-pause').addEventListener('click', () => api.action('pause'));
  $('c-shot').addEventListener('click', () => api.action('shot'));
  $('c-stop').addEventListener('click', () => api.action('stop'));
  $('c-settings').addEventListener('click', () => api.action('settings'));
  $('c-open').addEventListener('click', () => api.action('show'));
  $('c-close').addEventListener('click', () => api.action('close'));
  api.onUpdate(render);
  render({ state: 'idle' });
})();
