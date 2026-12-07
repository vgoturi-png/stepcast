'use strict';

// Writes a step-by-step guide as HTML (one self-contained file), Markdown (folder with images) or Word.
// Everything is written locally and nothing existing is overwritten.

const fs = require('fs');
const path = require('path');
const { uniquePath, sanitizeName } = require('./storage');

const FORMATS = ['html', 'md', 'docx'];

function readImage(step) {
  try {
    return fs.readFileSync(step.filePath);
  } catch {
    return null;
  }
}

// Width and height from a PNG header.
function pngSize(buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const escapeMd = (s) => String(s ?? '').replace(/([\\`*_[\]<>#|])/g, '\\$1');
const lines = (s) => String(s ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

function buildHtml(guide, steps) {
  const paragraphs = (s) => lines(s).map((l) => `<p>${escapeHtml(l)}</p>`).join('\n');
  const section = (heading, text) => (lines(text).length ? `<h2>${heading}</h2>\n${paragraphs(text)}\n` : '');
  const items = steps.map((step) => {
    const image = readImage(step);
    const picture = image
      ? `<img alt="${escapeHtml(step.caption)}" src="data:image/png;base64,${image.toString('base64')}">`
      : '<p><em>Picture not found.</em></p>';
    return `<li>\n<p>${escapeHtml(step.caption).replace(/\r?\n/g, '<br>')}</p>\n${picture}\n</li>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(guide.title)}</title>
<style>
body{font-family:Segoe UI,system-ui,sans-serif;max-width:900px;margin:32px auto;padding:0 20px;color:#1c1830;line-height:1.5}
img{max-width:100%;border:1px solid #ccc;border-radius:6px}
li{margin-bottom:28px;font-size:16px}
</style>
</head>
<body>
<h1>${escapeHtml(guide.title)}</h1>
${section('Objective', guide.objective)}${section('Prerequisites', guide.prerequisites)}<h2>Steps</h2>
<ol>
${items}
</ol>
</body>
</html>
`;
}

// images[i] is the relative path of step i's picture, or null when it is missing.
function buildMarkdown(guide, steps, images) {
  const out = [`# ${escapeMd(guide.title)}`, ''];
  for (const [heading, text] of [['Objective', guide.objective], ['Prerequisites', guide.prerequisites]]) {
    if (lines(text).length) out.push(`## ${heading}`, '', ...lines(text).flatMap((l) => [escapeMd(l), '']));
  }
  out.push('## Steps', '');
  steps.forEach((step, i) => {
    const caption = lines(step.caption).map(escapeMd).join(' ') || `Step ${i + 1}`;
    out.push(`${i + 1}. ${caption}`, '');
    out.push(images[i] ? `   ![Step ${i + 1}](${images[i]})` : '   _Picture not found._', '');
  });
  return out.join('\n');
}

async function buildDocx(guide, steps) {
  const { Document, Packer, Paragraph, ImageRun, HeadingLevel, AlignmentType } = require('docx');
  const heading = (text, level) => new Paragraph({ text, heading: level });
  const children = [heading(guide.title, HeadingLevel.TITLE)];
  for (const [title, text] of [['Objective', guide.objective], ['Prerequisites', guide.prerequisites]]) {
    if (!lines(text).length) continue;
    children.push(heading(title, HeadingLevel.HEADING_1), ...lines(text).map((l) => new Paragraph(l)));
  }
  children.push(heading('Steps', HeadingLevel.HEADING_1));
  for (const step of steps) {
    children.push(new Paragraph({ text: lines(step.caption).join(' '), numbering: { reference: 'steps', level: 0 } }));
    const image = readImage(step);
    if (!image) {
      children.push(new Paragraph('Picture not found.'));
      continue;
    }
    const size = pngSize(image);
    const scale = Math.min(1, 580 / size.width, 700 / size.height);
    children.push(new Paragraph({
      children: [new ImageRun({
        type: 'png',
        data: image,
        transformation: { width: Math.round(size.width * scale), height: Math.round(size.height * scale) },
        altText: { name: 'Step picture', title: 'Step picture', description: lines(step.caption).join(' ') },
      })],
      spacing: { after: 240 },
    }));
  }
  const doc = new Document({
    numbering: {
      config: [{
        reference: 'steps',
        levels: [{
          level: 0,
          format: 'decimal',
          text: '%1.',
          alignment: AlignmentType.LEFT,
          style: { paragraph: { indent: { left: 720, hanging: 360 } } },
        }],
      }],
    },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
}

// Writes the guide into outDir and returns the path of the main file.
async function exportGuide({ format, outDir, guide, steps }) {
  if (!FORMATS.includes(format)) throw new Error('Unknown export format.');
  if (!steps.length) throw new Error('The guide has no steps. Tick at least one step.');
  fs.mkdirSync(outDir, { recursive: true });
  const base = sanitizeName(guide.title);

  if (format === 'md') {
    const folder = uniquePath(outDir, base, '');
    fs.mkdirSync(path.join(folder, 'images'), { recursive: true });
    const images = steps.map((step, i) => {
      const image = readImage(step);
      if (!image) return null;
      const name = `step-${i + 1}.png`;
      fs.writeFileSync(path.join(folder, 'images', name), image, { flag: 'wx' });
      return `images/${name}`;
    });
    const file = path.join(folder, `${base}.md`);
    fs.writeFileSync(file, buildMarkdown(guide, steps, images), { flag: 'wx' });
    return file;
  }

  const content = format === 'html' ? buildHtml(guide, steps) : await buildDocx(guide, steps);
  const file = uniquePath(outDir, base, `.${format}`);
  fs.writeFileSync(file, content, { flag: 'wx' });
  return file;
}

module.exports = { exportGuide, buildHtml, buildMarkdown, FORMATS };
