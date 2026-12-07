'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const storage = require('../src/main/storage');
const media = require('../src/main/media');
const guide = require('../src/main/guide');

const created = [];
process.on('exit', () => created.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-features-test-'));
  created.push(dir);
  return dir;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWpEKgAAAABJRU5ErkJggg==', 'base64');
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function libraryWithSteps() {
  const root = path.join(tmp(), 'ScreenRecorder');
  const lib = await storage.Library.open(root);
  const files = ['a.png', 'b.png'].map((name) => path.join(lib.dirs.screenshots, name));
  files.forEach((f) => fs.writeFileSync(f, PNG));
  lib.addStep({ session: 's1', filePath: files[1], takenAtMs: 4000, caption: 'Second', x: 3, y: 4, title: 'Notepad' });
  lib.addStep({ session: 's1', filePath: files[0], takenAtMs: 1000, caption: 'First' });
  const video = path.join(lib.dirs.recordings, 'v.mp4');
  fs.writeFileSync(video, 'video');
  const rec = lib.addRecording({ title: 'Demo', filePath: video, format: 'mp4', durationMs: 5000 });
  lib.linkSession('s1', rec.id);
  return { root, lib, rec, files };
}

test('steps are linked to the recording, ordered by time, and survive a restart', async () => {
  const { root, lib, rec } = await libraryWithSteps();
  const [first] = lib.listSteps(rec.id);
  lib.updateStep(first.id, { caption: 'Edited', included: false });
  lib.saveGuide(rec.id, { title: 'How to', objective: 'Learn', prerequisites: 'None' });

  const again = await storage.Library.open(root);
  const steps = again.listSteps(rec.id);
  assert.deepEqual(steps.map((s) => s.caption), ['Edited', 'Second']);
  assert.equal(steps[0].included, false);
  assert.equal(steps[1].windowTitle, 'Notepad');
  assert.equal(again.listRecordings()[0].stepCount, 2);
  assert.equal(again.getGuide(rec.id).title, 'How to');
});

test('deleting a recording keeps the step pictures on disk', async () => {
  const { lib, rec, files } = await libraryWithSteps();
  lib.deleteRecording(rec.id);
  assert.equal(lib.listSteps(rec.id).length, 0);
  assert.ok(files.every((f) => fs.existsSync(f)));
});

test('Step mode use is remembered even with no clicks, and forgotten with the recording', async () => {
  const { root, lib, rec } = await libraryWithSteps();
  assert.equal(lib.usedStepMode(rec.id), false);
  lib.markStepMode(rec.id);
  lib.markStepMode(rec.id);
  const again = await storage.Library.open(root);
  assert.equal(again.usedStepMode(rec.id), true);
  again.deleteRecording(rec.id);
  assert.equal(again.usedStepMode(rec.id), false);
});

test('manual screenshots can become steps, once', async () => {
  const lib = await storage.Library.open(path.join(tmp(), 'ScreenRecorder'));
  lib.saveScreenshot(PNG, { session: 's2', takenAtMs: 100 });
  const video = path.join(lib.dirs.recordings, 'v.mp4');
  fs.writeFileSync(video, 'video');
  const rec = lib.addRecording({ title: 'Shots', filePath: video, format: 'mp4' });
  lib.linkSession('s2', rec.id);
  assert.equal(lib.stepsFromScreenshots(rec.id), 1);
  assert.equal(lib.stepsFromScreenshots(rec.id), 0);
});

test('a guide exports to HTML, Markdown and Word without overwriting', async () => {
  const outDir = tmp();
  const picture = path.join(outDir, 'p.png');
  fs.writeFileSync(picture, PNG);
  const input = {
    outDir,
    guide: { title: 'Send <mail>', objective: 'Send it', prerequisites: 'An account' },
    steps: [{ filePath: picture, caption: 'Click <Send> & wait' }],
  };
  const html = await guide.exportGuide({ ...input, format: 'html' });
  const htmlAgain = await guide.exportGuide({ ...input, format: 'html' });
  assert.notEqual(html, htmlAgain);
  const text = fs.readFileSync(html, 'utf8');
  assert.ok(text.includes('Click &lt;Send&gt; &amp; wait'));
  assert.ok(text.includes('data:image/png;base64,'));
  assert.ok(!text.includes('<Send>'));

  const md = await guide.exportGuide({ ...input, format: 'md' });
  assert.ok(fs.readFileSync(md, 'utf8').includes('images/step-1.png'));
  assert.ok(fs.existsSync(path.join(path.dirname(md), 'images', 'step-1.png')));

  const docx = await guide.exportGuide({ ...input, format: 'docx' });
  assert.equal(fs.readFileSync(docx).subarray(0, 2).toString(), 'PK');
  await assert.rejects(guide.exportGuide({ ...input, format: 'docx', steps: [] }));
});

test('trim copies at a keyframe, re-encodes between keyframes, and never touches the original', async () => {
  const dir = tmp();
  const source = path.join(dir, 'source.mp4');
  await media.runFfmpeg(ffmpegPath, ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=8:size=320x240:rate=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', source]);
  const before = sha(source);
  const keys = await media.keyframeTimes(ffmpegPath, source);
  assert.deepEqual(keys.map((k) => Math.round(k)), [0, 2, 4, 6]);

  const copied = await media.trimVideo(ffmpegPath, source, path.join(dir, 'copy.mp4'), 2.2, 6);
  assert.equal(copied.mode, 'copy');
  assert.equal(Math.round(copied.start), 2);
  const exact = await media.trimVideo(ffmpegPath, source, path.join(dir, 'exact.mp4'), 3, 5);
  assert.equal(exact.mode, 'reencode');
  const frames = await media.keyframeTimes(ffmpegPath, path.join(dir, 'exact.mp4'));
  assert.ok(frames.length >= 1);

  await assert.rejects(media.trimVideo(ffmpegPath, source, path.join(dir, 'copy.mp4'), 0, 2), /overwrite/i);
  await assert.rejects(media.trimVideo(ffmpegPath, source, path.join(dir, 'bad.mp4'), 5, 2));
  assert.equal(sha(source), before);
});
