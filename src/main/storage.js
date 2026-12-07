'use strict';

// Local storage for the Screen Recorder: folders, a SQLite catalog (sql.js, file-backed),
// and file rules that never overwrite and never delete automatically.

const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

const DB_FILE = 'library.sqlite';

const FOLDERS = {
  recordings: 'Recordings',
  thumbnails: path.join('Recordings', 'Thumbnails'),
  screenshots: 'Screenshots',
  documentation: 'Documentation',
  trash: 'Trash',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS recordings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  file_path TEXT NOT NULL UNIQUE,
  format TEXT NOT NULL,
  resolution TEXT,
  source_name TEXT,
  created_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  thumbnail_path TEXT
);
CREATE TABLE IF NOT EXISTS screenshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id INTEGER,
  session TEXT,
  file_path TEXT NOT NULL UNIQUE,
  taken_at_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_shots_recording ON screenshots(recording_id);
CREATE INDEX IF NOT EXISTS idx_shots_session ON screenshots(session);
CREATE TABLE IF NOT EXISTS steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recording_id INTEGER,
  session TEXT,
  file_path TEXT NOT NULL UNIQUE,
  click_x INTEGER,
  click_y INTEGER,
  screen_x INTEGER,
  screen_y INTEGER,
  window_title TEXT,
  button TEXT,
  taken_at_ms INTEGER NOT NULL DEFAULT 0,
  caption TEXT NOT NULL DEFAULT '',
  included INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_steps_recording ON steps(recording_id);
CREATE TABLE IF NOT EXISTS step_mode (
  recording_id INTEGER PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS guides (
  recording_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  objective TEXT NOT NULL DEFAULT '',
  prerequisites TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);
`;

let sqlModulePromise = null;
function loadSql() {
  if (!sqlModulePromise) sqlModulePromise = initSqlJs();
  return sqlModulePromise;
}

function defaultRoot(documentsDir) {
  return path.join(documentsDir, 'ScreenRecorder');
}

function folderPaths(root) {
  const out = {};
  for (const [key, rel] of Object.entries(FOLDERS)) out[key] = path.join(root, rel);
  return out;
}

function ensureLayout(root) {
  for (const dir of Object.values(folderPaths(root))) fs.mkdirSync(dir, { recursive: true });
  return root;
}

// Returns a path that does not exist yet: "name.ext", then "name (1).ext", ...
function uniquePath(dir, baseName, ext) {
  let candidate = path.join(dir, baseName + ext);
  for (let n = 1; fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${baseName} (${n})${ext}`);
  }
  return candidate;
}

// Makes a string safe as a Windows file name.
function sanitizeName(name) {
  let s = String(name ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 120);
  if (!s) s = 'Untitled';
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
  return s;
}

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
}

function readConfig(configFile, fallbackRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    if (parsed && typeof parsed.storageRoot === 'string' && parsed.storageRoot) {
      return { storageRoot: parsed.storageRoot };
    }
  } catch {
    // missing or unreadable config: use the default location
  }
  return { storageRoot: fallbackRoot };
}

function writeConfig(configFile, config) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  const tmp = `${configFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, configFile);
}

function dirStats(dir) {
  let files = 0;
  let bytes = 0;
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(full).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

// The one place that counts recordings and sizes. My Recordings and Storage both use it.
// Missing files are excluded: they have no video to count.
function libraryTotals(recordings) {
  let count = 0;
  let sizeBytes = 0;
  let longestMs = 0;
  let missingCount = 0;
  for (const r of recordings) {
    if (!r.exists) {
      missingCount += 1;
      continue;
    }
    count += 1;
    sizeBytes += r.sizeBytes || 0;
    longestMs = Math.max(longestMs, r.durationMs || 0);
  }
  return { count, sizeBytes, longestMs, missingCount };
}

class Library {
  constructor(root, db, dbPath) {
    this.root = root;
    this.db = db;
    this.dbPath = dbPath;
  }

  // Opens (or creates) the catalog stored inside the storage root.
  static async open(root) {
    ensureLayout(root);
    const SQL = await loadSql();
    const dbPath = path.join(root, DB_FILE);
    const db = fs.existsSync(dbPath)
      ? new SQL.Database(fs.readFileSync(dbPath))
      : new SQL.Database();
    db.exec(SCHEMA);
    const lib = new Library(root, db, dbPath);
    lib.save();
    return lib;
  }

  // Writes the catalog to disk atomically so a crash cannot leave a half-written file.
  save() {
    const tmp = `${this.dbPath}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(this.db.export()));
    fs.renameSync(tmp, this.dbPath);
  }

  get dirs() {
    return folderPaths(this.root);
  }

  rel(absPath) {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  abs(relPath) {
    return path.join(this.root, ...relPath.split('/'));
  }

  run(sql, params = []) {
    this.db.run(sql, params);
  }

  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      return rows;
    } finally {
      stmt.free();
    }
  }

  lastId() {
    return this.all('SELECT last_insert_rowid() AS id')[0].id;
  }

  getRow(id) {
    return this.all('SELECT * FROM recordings WHERE id = ?', [id])[0] || null;
  }

  toRecording(row) {
    const filePath = this.abs(row.file_path);
    const exists = fs.existsSync(filePath);
    return {
      id: row.id,
      title: row.title,
      format: row.format,
      resolution: row.resolution,
      sourceName: row.source_name,
      createdAt: row.created_at,
      durationMs: row.duration_ms,
      sizeBytes: exists ? fs.statSync(filePath).size : row.size_bytes,
      screenshotCount: row.screenshot_count || 0,
      stepCount: row.step_count || 0,
      filePath,
      exists,
      thumbnailPath: row.thumbnail_path ? this.abs(row.thumbnail_path) : null,
    };
  }

  getRecording(id) {
    const row = this.getRow(id);
    return row ? this.toRecording(this.withCounts(row)) : null;
  }

  withCounts(row) {
    const count = this.all('SELECT COUNT(*) AS n FROM screenshots WHERE recording_id = ?', [row.id])[0].n;
    const steps = this.all('SELECT COUNT(*) AS n FROM steps WHERE recording_id = ?', [row.id])[0].n;
    return { ...row, screenshot_count: count, step_count: steps };
  }

  addRecording({ title, filePath, format, resolution, sourceName, durationMs, thumbnailPath }) {
    const size = fs.statSync(filePath).size;
    this.run(
      `INSERT INTO recordings
         (title, file_path, format, resolution, source_name, created_at, duration_ms, size_bytes, thumbnail_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        title,
        this.rel(filePath),
        format,
        resolution || null,
        sourceName || null,
        new Date().toISOString(),
        Math.max(0, Math.round(durationMs || 0)),
        size,
        thumbnailPath ? this.rel(thumbnailPath) : null,
      ],
    );
    const id = this.lastId();
    this.save();
    return this.getRecording(id);
  }

  listRecordings({ query = '' } = {}) {
    const pattern = `%${String(query).trim().replace(/[\\%_]/g, '\\$&')}%`;
    const rows = this.all(
      `SELECT r.*, (SELECT COUNT(*) FROM screenshots s WHERE s.recording_id = r.id) AS screenshot_count,
              (SELECT COUNT(*) FROM steps t WHERE t.recording_id = r.id) AS step_count
         FROM recordings r
        WHERE r.title LIKE ? ESCAPE '\\'
        ORDER BY r.created_at DESC, r.id DESC`,
      [pattern],
    );
    return rows.map((row) => this.toRecording(row));
  }

  // Renames the title and the file on disk. Never overwrites: a clashing name gets " (1)".
  renameRecording(id, newTitle) {
    const row = this.getRow(id);
    if (!row) throw new Error('Recording not found.');
    const title = String(newTitle ?? '').trim().slice(0, 200);
    if (!title) throw new Error('The title cannot be empty.');

    const oldPath = this.abs(row.file_path);
    const dir = path.dirname(oldPath);
    const ext = path.extname(oldPath);
    const base = sanitizeName(title);

    let newPath = oldPath;
    if (path.basename(oldPath, ext) !== base) {
      newPath = uniquePath(dir, base, ext);
      if (fs.existsSync(oldPath)) fs.renameSync(oldPath, newPath);
    }
    this.run('UPDATE recordings SET title = ?, file_path = ? WHERE id = ?', [title, this.rel(newPath), id]);
    this.save();
    return this.getRecording(id);
  }

  // Points a recording at its converted file (used when a background MP4 conversion finishes).
  setRecordingFile(id, filePath, format) {
    const size = fs.statSync(filePath).size;
    this.run(
      'UPDATE recordings SET file_path = ?, format = ?, size_bytes = ? WHERE id = ?',
      [this.rel(filePath), format, size, id],
    );
    this.save();
    return this.getRecording(id);
  }

  // Moves the video and thumbnail into Trash and removes the catalog entry.
  // Nothing is erased: the user empties Trash themselves.
  deleteRecording(id) {
    const row = this.getRow(id);
    if (!row) throw new Error('Recording not found.');
    const movedTo = [];
    for (const rel of [row.file_path, row.thumbnail_path]) {
      if (!rel) continue;
      const src = this.abs(rel);
      if (!fs.existsSync(src)) continue;
      const ext = path.extname(src);
      const dest = uniquePath(this.dirs.trash, path.basename(src, ext), ext);
      fs.renameSync(src, dest);
      movedTo.push(dest);
    }
    this.run('DELETE FROM recordings WHERE id = ?', [id]);
    this.unlinkExtras(id);
    this.save();
    return { movedTo };
  }

  // Saves a PNG screenshot. Files are created with 'wx', so an existing file is never replaced.
  saveScreenshot(buffer, { session = null, takenAtMs = 0, recordingId = null } = {}) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = uniquePath(this.dirs.screenshots, `Screenshot ${stamp}`, '.png');
    fs.writeFileSync(file, buffer, { flag: 'wx' });
    this.run(
      `INSERT INTO screenshots (recording_id, session, file_path, taken_at_ms, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [recordingId, session, this.rel(file), Math.round(takenAtMs), new Date().toISOString()],
    );
    const id = this.lastId();
    this.save();
    return { id, filePath: file };
  }

  // Attaches screenshots taken during a session to the recording saved from it.
  linkSession(session, recordingId) {
    if (!session) return;
    for (const table of ['screenshots', 'steps']) {
      this.run(`UPDATE ${table} SET recording_id = ? WHERE session = ? AND recording_id IS NULL`, [recordingId, session]);
    }
    this.save();
  }

  listScreenshots(recordingId) {
    return this.all(
      'SELECT id, file_path, taken_at_ms FROM screenshots WHERE recording_id = ? ORDER BY taken_at_ms',
      [recordingId],
    ).map((row) => ({ id: row.id, filePath: this.abs(row.file_path), takenAtMs: row.taken_at_ms }));
  }

  // When a recording leaves the library, its pictures stay on disk and are only unlinked.
  unlinkExtras(recordingId) {
    this.run('UPDATE screenshots SET recording_id = NULL WHERE recording_id = ?', [recordingId]);
    this.run('UPDATE steps SET recording_id = NULL WHERE recording_id = ?', [recordingId]);
    this.run('DELETE FROM guides WHERE recording_id = ?', [recordingId]);
    this.run('DELETE FROM step_mode WHERE recording_id = ?', [recordingId]);
  }

  // ---------- steps and guides ----------

  // Remembers that Step mode ran, so "no clicks captured" can be told apart from "Step mode was off".
  markStepMode(recordingId) {
    this.run('INSERT OR IGNORE INTO step_mode (recording_id) VALUES (?)', [recordingId]);
    this.save();
  }

  usedStepMode(recordingId) {
    return this.all('SELECT 1 FROM step_mode WHERE recording_id = ?', [recordingId]).length > 0;
  }

  addStep({ session, recordingId = null, filePath, x = null, y = null, screenX = null, screenY = null, title = '', button = null, takenAtMs = 0, caption = '' }) {
    this.run(
      `INSERT INTO steps (recording_id, session, file_path, click_x, click_y, screen_x, screen_y,
                          window_title, button, taken_at_ms, caption, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [recordingId, session || null, this.rel(filePath), x, y, screenX, screenY, title, button,
        Math.round(takenAtMs), caption, new Date().toISOString()],
    );
    const id = this.lastId();
    this.save();
    return id;
  }

  listSteps(recordingId) {
    return this.all('SELECT * FROM steps WHERE recording_id = ? ORDER BY taken_at_ms, id', [recordingId]).map((row) => ({
      id: row.id,
      filePath: this.abs(row.file_path),
      x: row.click_x,
      y: row.click_y,
      windowTitle: row.window_title || '',
      takenAtMs: row.taken_at_ms,
      caption: row.caption,
      included: Boolean(row.included),
    }));
  }

  updateStep(id, { caption, included }) {
    if (typeof caption === 'string') this.run('UPDATE steps SET caption = ? WHERE id = ?', [caption.slice(0, 2000), id]);
    if (typeof included === 'boolean') this.run('UPDATE steps SET included = ? WHERE id = ?', [included ? 1 : 0, id]);
    this.save();
  }

  // A recording made without Step mode can still get a guide from its manual screenshots.
  stepsFromScreenshots(recordingId) {
    if (this.listSteps(recordingId).length) return 0;
    const shots = this.listScreenshots(recordingId).filter((s) => fs.existsSync(s.filePath));
    shots.forEach((shot, i) => {
      this.addStep({ recordingId, filePath: shot.filePath, takenAtMs: shot.takenAtMs, caption: `Step ${i + 1}` });
    });
    return shots.length;
  }

  getGuide(recordingId) {
    const row = this.all('SELECT * FROM guides WHERE recording_id = ?', [recordingId])[0];
    if (row) return { title: row.title, objective: row.objective, prerequisites: row.prerequisites };
    const recording = this.getRow(recordingId);
    return { title: recording ? recording.title : 'Guide', objective: '', prerequisites: '' };
  }

  saveGuide(recordingId, { title, objective = '', prerequisites = '' }) {
    if (!this.getRow(recordingId)) throw new Error('Recording not found.');
    const clean = String(title ?? '').trim().slice(0, 200) || this.getRow(recordingId).title;
    this.run(
      `INSERT OR REPLACE INTO guides (recording_id, title, objective, prerequisites, updated_at) VALUES (?, ?, ?, ?, ?)`,
      [recordingId, clean, String(objective).slice(0, 5000), String(prerequisites).slice(0, 5000), new Date().toISOString()],
    );
    this.save();
    return this.getGuide(recordingId);
  }

  // Shared counts and sizes (missing files excluded).
  summary() {
    return libraryTotals(this.listRecordings({}));
  }

  // Compares every catalog entry with the disk. Missing videos stay listed and flagged,
  // so the user can remove them from the library. Nothing is deleted here.
  reconcile() {
    return { missingCount: this.summary().missingCount };
  }

  // Removes a missing recording from the catalog only. Refuses if the video file still exists.
  forget(id) {
    const row = this.getRow(id);
    if (!row) throw new Error('Recording not found.');
    if (fs.existsSync(this.abs(row.file_path))) {
      throw new Error('The video file still exists, so it was not removed. Use Delete to move it to Trash.');
    }
    this.run('DELETE FROM recordings WHERE id = ?', [id]);
    this.unlinkExtras(id);
    this.save();
    return { removed: true };
  }

  stats() {
    const folders = Object.entries(this.dirs).map(([key, dir]) => {
      const { files, bytes } = dirStats(dir);
      return { key, path: dir, files, bytes };
    });
    const totals = this.summary();
    const count = (table) => this.all(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;
    return {
      root: this.root,
      folders,
      recordingCount: totals.count,
      missingCount: totals.missingCount,
      totals,
      screenshotCount: count('screenshots'),
    };
  }
}

module.exports = {
  Library,
  libraryTotals,
  FOLDERS,
  defaultRoot,
  ensureLayout,
  uniquePath,
  sanitizeName,
  isInside,
  readConfig,
  writeConfig,
};
