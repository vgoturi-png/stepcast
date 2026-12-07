# Stepcast

> Your screen, your steps, your documents, all on your PC.

Local-first desktop screen recorder (Electron + FFmpeg + SQLite). Recordings stay on this computer.

Built with Claude and OpenBot.

**[Download for Windows](https://github.com/vgoturi-png/stepcast/releases/latest)** (installer or portable exe, not code-signed)

## Screenshots

The Stepcast interface, shown with example data.

**Recording options** (720p, 1080p or 4K)

![Recording options: capture source, quality, microphone, system audio, webcam bubble and Step mode](docs/screenshots/recording-options.png)

**Step mode:** each click becomes an editable step

![A guide step with editable text and a screenshot that has the clicked button circled in red](docs/screenshots/guide-step.png)

**Guide export** to Word, HTML or Markdown

![Guide title, objective, prerequisites and export buttons](docs/screenshots/guide-export.png)

**Trim** to a new file

![Trim controls with start and end times](docs/screenshots/trim.png)

## Run

```
npm install
npm start          # launch the app
npm test           # storage and FFmpeg unit tests
node_modules\electron\dist\electron.exe . --e2e   # records 5 s through the real UI and checks the library
```

## Where files go

Default: `Documents\ScreenRecorder\`

- `Recordings\` – MP4 videos (WebM if MP4 conversion fails)
- `Recordings\Thumbnails\` – first-frame thumbnails
- `Screenshots\` – PNG screenshots, linked to the recording they were taken in
- `Screenshots\Steps\` – Step mode pictures, one per mouse click, with a red circle on the click
- `Documentation\` – exported guides (Word, HTML, or a Markdown folder with its images)
- `Trash\` – deleted recordings are moved here; nothing is erased automatically
- `library.sqlite` – catalog of recordings, screenshots, steps and guide text

Change the folder under **Storage Management**. The app saves a small `config.json` in its user-data folder.

## Rules the code follows

- Files are never overwritten: clashing names get ` (1)`, and screenshots are written with exclusive create.
- Delete moves files to `Trash`; the app does not empty it.
- The renderer has no Node access (`contextIsolation`, `sandbox`). Only the `media` and `display-capture` permissions are granted; all others are denied.
- Recordings are never uploaded.

## Status

Built: recording controls (source or selected area, 720p/1080p/4K, mic, system audio, webcam bubble, Start/Pause/Resume/Stop, Screenshot, timer), side control panel, automatic save to MP4, GIF export, library (search, play, rename, download copy, show in folder, delete to Trash), storage folder management, settings, restart-safe SQLite catalog, Step mode (a screenshot per click), editable guides exported to Word, HTML or Markdown, and trimming to a new file.

Not built yet: AI analysis (OCR, screen-change detection, key frames), AI-written guide text, AI assistant, single browser-tab capture.
