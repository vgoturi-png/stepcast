'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const created = [];
process.on("exit", () => created.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const trackTemp = (d) => (created.push(d), d);
const storage = require('../src/main/storage');

function tmpRoot() {
  return trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), 'sr-storage-test-')));
}

function fakeVideo(dir, name, bytes = 'fake-video-data') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

test('creates the folder layout and the catalog', async () => {
  const root = path.join(tmpRoot(), 'ScreenRecorder');
  const lib = await storage.Library.open(root);
  for (const dir of Object.values(storage.FOLDERS)) {
    assert.ok(fs.statSync(path.join(root, dir)).isDirectory(), `${dir} exists`);
  }
  assert.ok(fs.existsSync(path.join(root, 'library.sqlite')));
  assert.equal(lib.listRecordings().length, 0);
});

test('recordings survive reopening the library (restart recovery)', async () => {
  const root = tmpRoot();
  let lib = await storage.Library.open(root);
  const file = fakeVideo(lib.dirs.recordings, 'Sales demo.webm');
  const rec = lib.addRecording({
    title: 'Sales demo', filePath: file, format: 'webm', resolution: '720p',
    sourceName: 'Entire screen', durationMs: 12345,
  });
  assert.equal(rec.title, 'Sales demo');
  assert.equal(rec.exists, true);

  lib = await storage.Library.open(root); // simulates an app restart
  const list = lib.listRecordings();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Sales demo');
  assert.equal(list[0].durationMs, 12345);
  assert.equal(list[0].resolution, '720p');
  assert.equal(list[0].filePath, file);
  assert.equal(list[0].sizeBytes, Buffer.byteLength('fake-video-data'));
});

test('search matches titles and treats % and _ literally', async () => {
  const root = tmpRoot();
  const lib = await storage.Library.open(root);
  for (const title of ['Invoice import', 'Invoice_export', '100% done']) {
    lib.addRecording({
      title, filePath: fakeVideo(lib.dirs.recordings, storage.sanitizeName(title) + '.webm'),
      format: 'webm', durationMs: 1,
    });
  }
  assert.equal(lib.listRecordings({ query: 'invoice' }).length, 2);
  assert.equal(lib.listRecordings({ query: 'Invoice_' }).length, 1);
  assert.equal(lib.listRecordings({ query: '%' }).length, 1);
  assert.equal(lib.listRecordings({ query: '' }).length, 3);
});

test('rename changes the file name and never overwrites another file', async () => {
  const lib = await storage.Library.open(tmpRoot());
  const a = lib.addRecording({ title: 'A', filePath: fakeVideo(lib.dirs.recordings, 'A.webm'), format: 'webm', durationMs: 1 });
  const b = lib.addRecording({ title: 'B', filePath: fakeVideo(lib.dirs.recordings, 'B.webm', 'b-data'), format: 'webm', durationMs: 1 });

  const renamed = lib.renameRecording(a.id, 'B');
  assert.equal(renamed.title, 'B');
  assert.equal(path.basename(renamed.filePath), 'B (1).webm');
  assert.equal(fs.readFileSync(lib.getRecording(b.id).filePath, 'utf8'), 'b-data', 'existing B untouched');
  assert.ok(renamed.exists);
});

test('rename rejects an empty title and an unknown id', async () => {
  const lib = await storage.Library.open(tmpRoot());
  const a = lib.addRecording({ title: 'A', filePath: fakeVideo(lib.dirs.recordings, 'A.webm'), format: 'webm', durationMs: 1 });
  assert.throws(() => lib.renameRecording(a.id, '   '), /cannot be empty/);
  assert.throws(() => lib.renameRecording(999, 'x'), /not found/);
});

test('delete moves the file to Trash and keeps nothing else', async () => {
  const lib = await storage.Library.open(tmpRoot());
  const file = fakeVideo(lib.dirs.recordings, 'Old.webm', 'keep-me');
  const rec = lib.addRecording({ title: 'Old', filePath: file, format: 'webm', durationMs: 1 });
  const { movedTo } = lib.deleteRecording(rec.id);
  assert.equal(movedTo.length, 1);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(movedTo[0], 'utf8'), 'keep-me', 'nothing erased; file is in Trash');
  assert.equal(lib.listRecordings().length, 0);
});

test('screenshots are linked to the recording saved from their session', async () => {
  const lib = await storage.Library.open(tmpRoot());
  const shot = lib.saveScreenshot(Buffer.from('png-bytes'), { session: 'sess-1', takenAtMs: 4200 });
  assert.ok(fs.existsSync(shot.filePath));
  const file = fakeVideo(lib.dirs.recordings, 'Session.webm');
  const rec = lib.addRecording({ title: 'Session', filePath: file, format: 'webm', durationMs: 1 });
  lib.linkSession('sess-1', rec.id);

  const shots = lib.listScreenshots(rec.id);
  assert.equal(shots.length, 1);
  assert.equal(shots[0].takenAtMs, 4200);
  assert.equal(lib.getRecording(rec.id).screenshotCount, 1);
});

test('stats reports counts and sizes per folder', async () => {
  const lib = await storage.Library.open(tmpRoot());
  lib.addRecording({ title: 'S', filePath: fakeVideo(lib.dirs.recordings, 'S.webm', '12345'), format: 'webm', durationMs: 1 });
  const stats = lib.stats();
  assert.equal(stats.recordingCount, 1);
  const recordings = stats.folders.find((f) => f.key === 'recordings');
  assert.equal(recordings.files, 1);
  assert.equal(recordings.bytes, 5);
});

test('sanitizeName removes characters Windows rejects and reserved names', () => {
  assert.equal(storage.sanitizeName('a/b:c*d?'), 'a_b_c_d_');
  assert.equal(storage.sanitizeName('  trailing dots... '), 'trailing dots');
  assert.equal(storage.sanitizeName('CON'), '_CON');
  assert.equal(storage.sanitizeName(''), 'Untitled');
});

test('uniquePath never returns an existing file', () => {
  const dir = tmpRoot();
  fakeVideo(dir, 'x.mp4');
  fakeVideo(dir, 'x (1).mp4');
  assert.equal(path.basename(storage.uniquePath(dir, 'x', '.mp4')), 'x (2).mp4');
});

test('isInside blocks paths outside the storage root', () => {
  const root = path.resolve('C:/Users/me/Documents/ScreenRecorder');
  assert.equal(storage.isInside(root, path.join(root, 'Recordings')), true);
  assert.equal(storage.isInside(root, path.join(root, '..', 'other')), false);
});

test('config falls back to the default when missing or invalid', () => {
  const dir = tmpRoot();
  const cfg = path.join(dir, 'config.json');
  assert.deepEqual(storage.readConfig(cfg, '/default'), { storageRoot: '/default' });
  fs.writeFileSync(cfg, '{not json');
  assert.deepEqual(storage.readConfig(cfg, '/default'), { storageRoot: '/default' });
  storage.writeConfig(cfg, { storageRoot: '/custom' });
  assert.deepEqual(storage.readConfig(cfg, '/default'), { storageRoot: '/custom' });
});

test('missing video files are flagged and left out of the totals', async () => {
  const root = tmpRoot();
  const lib = await storage.Library.open(root);
  const keep = lib.addRecording({
    title: 'Keep me', filePath: fakeVideo(lib.dirs.recordings, 'keep.webm', 'abcd'),
    format: 'webm', durationMs: 5000,
  });
  const gone = lib.addRecording({
    title: 'Gone', filePath: fakeVideo(lib.dirs.recordings, 'gone.webm', 'xxxxxxxx'),
    format: 'webm', durationMs: 9000,
  });
  fs.rmSync(gone.filePath); // the video disappears from disk

  const totals = lib.summary();
  assert.equal(totals.count, 1);
  assert.equal(totals.missingCount, 1);
  assert.equal(totals.sizeBytes, 4);
  assert.equal(totals.longestMs, 5000);

  const flagged = lib.listRecordings().find((r) => r.id === gone.id);
  assert.equal(flagged.exists, false, 'the missing entry stays listed and flagged');
  assert.equal(lib.listRecordings().find((r) => r.id === keep.id).exists, true);
});

test('Storage and My Recordings use the same counts and sizes', async () => {
  const root = tmpRoot();
  const lib = await storage.Library.open(root);
  lib.addRecording({ title: 'One', filePath: fakeVideo(lib.dirs.recordings, 'one.webm', 'aaaa'), format: 'webm', durationMs: 1000 });
  const two = lib.addRecording({ title: 'Two', filePath: fakeVideo(lib.dirs.recordings, 'two.webm', 'bbbbbb'), format: 'webm', durationMs: 2000 });
  fs.rmSync(two.filePath);

  const stats = lib.stats();
  const summary = lib.summary();
  assert.deepEqual(stats.totals, summary);
  assert.equal(stats.recordingCount, summary.count);
  assert.equal(stats.missingCount, summary.missingCount);
});

test('reconcile reports missing videos without deleting catalog rows', async () => {
  const root = tmpRoot();
  const lib = await storage.Library.open(root);
  const rec = lib.addRecording({ title: 'Lost', filePath: fakeVideo(lib.dirs.recordings, 'lost.webm'), format: 'webm', durationMs: 1 });
  fs.rmSync(rec.filePath);

  assert.equal(lib.reconcile().missingCount, 1);
  assert.equal(lib.listRecordings().length, 1, 'the catalog row is kept until the user removes it');
});

test('missing status survives a restart', async () => {
  const root = tmpRoot();
  let lib = await storage.Library.open(root);
  const rec = lib.addRecording({ title: 'Gone later', filePath: fakeVideo(lib.dirs.recordings, 'later.webm'), format: 'webm', durationMs: 1 });
  fs.rmSync(rec.filePath);

  lib = await storage.Library.open(root); // simulates an app restart
  assert.equal(lib.reconcile().missingCount, 1);
});

test('Remove from library deletes only the catalog entry, and refuses while the video exists', async () => {
  const root = tmpRoot();
  const lib = await storage.Library.open(root);
  const present = lib.addRecording({ title: 'Present', filePath: fakeVideo(lib.dirs.recordings, 'present.webm'), format: 'webm', durationMs: 1 });
  const missing = lib.addRecording({ title: 'Missing', filePath: fakeVideo(lib.dirs.recordings, 'missing.webm'), format: 'webm', durationMs: 1 });
  fs.rmSync(missing.filePath);

  assert.throws(() => lib.forget(present.id), /still exists/);
  assert.equal(lib.listRecordings().length, 2, 'refused removal changes nothing');

  assert.deepEqual(lib.forget(missing.id), { removed: true });
  const left = lib.listRecordings();
  assert.equal(left.length, 1);
  assert.equal(left[0].id, present.id);
  assert.ok(fs.existsSync(present.filePath), 'the other video file is untouched');
});
