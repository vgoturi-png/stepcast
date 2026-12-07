'use strict';

// Runs the click watcher for one recording session and keeps the recording clock for step timestamps.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SCRIPT = path.join(__dirname, 'click-watcher.ps1');
const READY_TIMEOUT_MS = 20000;

function powershellPath() {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Default step text; the user can edit it before exporting.
function defaultCaption({ title, button }) {
  const verb = button === 'right' ? 'Right-click' : 'Click';
  return title ? `${verb} in "${title}"` : `${verb} on the screen`;
}

// dir: folder for this session's step pictures. onStep receives each finished step.
// The watcher starts paused; call begin() when the recording actually starts.
function startStepSession({ dir, ownPid, onStep }) {
  fs.mkdirSync(dir, { recursive: true });
  const pausedFile = path.join(dir, '.paused');
  const stopFile = path.join(dir, '.stop');
  fs.rmSync(stopFile, { force: true });
  fs.writeFileSync(pausedFile, '');

  const proc = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', '& ([scriptblock]::Create([Console]::In.ReadToEnd()))'], {
    windowsHide: true,
    env: { ...process.env, SC_STEP_DIR: dir, SC_OWN_PID: String(ownPid) },
  });
  proc.stdin.end(fs.readFileSync(SCRIPT, 'utf8'));

  let startedAt = 0;
  let pausedAt = 0;
  let pausedMs = 0;
  let buffer = '';
  let errors = '';
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const timer = setTimeout(() => {
    readyReject(new Error('Step mode did not start in time.'));
    proc.kill();
  }, READY_TIMEOUT_MS);
  const exited = new Promise((resolve) => {
    proc.on('close', resolve);
    proc.on('error', resolve);
  });
  exited.then(() => {
    clearTimeout(timer);
    readyReject(new Error(errors.trim().split('\n')[0] || 'Step mode could not start.'));
  });

  proc.stderr.on('data', (chunk) => {
    errors = (errors + chunk).slice(-2000);
  });
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop();
    for (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.ready) {
        clearTimeout(timer);
        readyResolve();
      } else if (event.file && startedAt && path.dirname(path.resolve(event.file)) === path.resolve(dir)) {
        const takenAtMs = Math.max(0, event.time - startedAt - pausedMs);
        try {
          onStep({ ...event, takenAtMs, caption: defaultCaption(event) });
        } catch (err) {
          console.error('Could not save a step:', err.message);
        }
      }
    }
  });

  return {
    ready,
    begin() {
      startedAt = Date.now();
      fs.rmSync(pausedFile, { force: true });
    },
    pause() {
      if (pausedAt) return;
      pausedAt = Date.now();
      fs.writeFileSync(pausedFile, '');
    },
    resume() {
      if (!pausedAt) return;
      pausedMs += Date.now() - pausedAt;
      pausedAt = 0;
      fs.rmSync(pausedFile, { force: true });
    },
    // Lets an in-progress picture finish, then removes the control files.
    async stop() {
      fs.writeFileSync(stopFile, '');
      const killer = setTimeout(() => proc.kill(), 3000);
      await exited;
      clearTimeout(killer);
      fs.rmSync(stopFile, { force: true });
      fs.rmSync(pausedFile, { force: true });
    },
    kill() {
      proc.kill();
    },
  };
}

module.exports = { startStepSession, defaultCaption };
