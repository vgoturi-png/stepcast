'use strict';

// FFmpeg helpers. All runs use -n (never overwrite an existing output file).
// On failure, an output file is removed only if this call created it.

const fs = require('fs');
const { spawn } = require('child_process');

// A hung FFmpeg must not block the save forever: kill it after timeoutMs.
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function runFfmpeg(ffmpegPath, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath || !fs.existsSync(ffmpegPath)) {
      reject(new Error('FFmpeg binary not found.'));
      return;
    }
    const proc = spawn(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
      windowsHide: true,
    });
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
    }, timeoutMs);
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error('FFmpeg timed out and was stopped.'));
      else if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.trim()}`));
    });
  });
}

async function encodeWithRollback(ffmpegPath, args, output, timeoutMs) {
  // FFmpeg 6 exits 0 when -n blocks an existing file, so check explicitly.
  if (fs.existsSync(output)) throw new Error(`Refusing to overwrite ${output}`);
  try {
    await runFfmpeg(ffmpegPath, args, timeoutMs);
    if (!fs.existsSync(output) || fs.statSync(output).size === 0) {
      throw new Error(`FFmpeg produced no output: ${output}`);
    }
  } catch (err) {
    fs.rmSync(output, { force: true }); // safe: we verified it did not exist before this call
    throw err;
  }
}

// WebM from MediaRecorder -> H.264/AAC MP4 with the moov atom at the front (plays in browsers while copying).
// Crop from fractions of the full frame (0..1), so it works at any capture resolution.
// Width and height are rounded to even numbers, which yuv420p needs.
function cropFilter(crop) {
  if (!crop) return null;
  const f = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) throw new Error('Invalid crop value.');
    return Math.min(1, Math.max(0, v)).toFixed(4);
  };
  const x = f(crop.x);
  const y = f(crop.y);
  const w = f(crop.w);
  const h = f(crop.h);
  if (Number(w) <= 0 || Number(h) <= 0) throw new Error('Crop area is empty.');
  return `crop=trunc(iw*${w}/2)*2:trunc(ih*${h}/2)*2:trunc(iw*${x}/2)*2:trunc(ih*${y}/2)*2`;
}

function convertToMp4(ffmpegPath, input, output, crop = null, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const vf = cropFilter(crop);
  return encodeWithRollback(
    ffmpegPath,
    [
      '-n', '-i', input,
      ...(vf ? ['-vf', vf] : []),
      // MediaRecorder WebM reports an odd 1000 fps timebase; a fixed 30 fps keeps the encode fast.
      '-r', '30',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-g', '60', // a keyframe every 2 s, so trimming can usually copy without re-encoding
      '-movflags', '+faststart',
      '-c:a', 'aac', '-b:a', '160k',
      output,
    ],
    output,
    timeoutMs,
  );
}

// First frame as a 320px-wide JPEG thumbnail.
function makeThumbnail(ffmpegPath, input, output) {
  return encodeWithRollback(
    ffmpegPath,
    ['-n', '-i', input, '-frames:v', '1', '-vf', 'scale=320:-2', output],
    output,
  );
}

// Animated GIF from the first 60 seconds: 10 fps, 640 px wide, with a palette for good colours.
const GIF_MAX_SECONDS = 60;

function convertToGif(ffmpegPath, input, output) {
  return encodeWithRollback(
    ffmpegPath,
    [
      '-n', '-i', input, '-t', String(GIF_MAX_SECONDS),
      '-filter_complex', 'fps=10,scale=640:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer',
      '-loop', '0',
      output,
    ],
    output,
  );
}

// Times (seconds) of the keyframes. A stream copy can only start on one of these.
function keyframeTimes(ffmpegPath, input, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-nostdin', '-skip_frame', 'nokey', '-i', input,
      '-an', '-vf', 'showinfo', '-f', 'null', '-'], { windowsHide: true });
    const times = [];
    let rest = '';
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    proc.stderr.on('data', (chunk) => {
      const text = rest + chunk;
      const end = text.lastIndexOf('\n') + 1;
      rest = text.slice(end);
      for (const match of text.slice(0, end).matchAll(/pts_time:\s*([\d.]+)/g)) times.push(Number(match[1]));
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(times);
      else reject(new Error('Could not read the video.'));
    });
  });
}

// Copy (fast, lossless) when a keyframe sits at or just before the wanted start; otherwise re-encode.
const COPY_TOLERANCE_S = 0.5;

function planTrim(keyframes, start) {
  const before = keyframes.filter((t) => t <= start + 0.05);
  const key = before.length ? Math.max(...before) : null;
  if (key !== null && start - key <= COPY_TOLERANCE_S) return { copy: true, start: key };
  return { copy: false, start };
}

// Saves start..end (seconds) of input as a new MP4. Never overwrites.
async function trimVideo(ffmpegPath, input, output, start, end) {
  if (!(start >= 0) || !(end > start)) throw new Error('The end time must be after the start time.');
  const isMp4 = /\.mp4$/i.test(input);
  const plan = isMp4 ? planTrim(await keyframeTimes(ffmpegPath, input), start) : { copy: false, start };
  const codec = plan.copy
    ? ['-c', 'copy', '-avoid_negative_ts', 'make_zero']
    : ['-r', '30', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'aac', '-b:a', '160k'];
  await encodeWithRollback(
    ffmpegPath,
    ['-n', '-ss', plan.start.toFixed(3), '-i', input, '-t', (end - plan.start).toFixed(3), ...codec, '-movflags', '+faststart', output],
    output,
    DEFAULT_TIMEOUT_MS,
  );
  return { mode: plan.copy ? 'copy' : 'reencode', start: plan.start, end };
}

module.exports = { runFfmpeg, convertToMp4, makeThumbnail, cropFilter, convertToGif, keyframeTimes, planTrim, trimVideo };
