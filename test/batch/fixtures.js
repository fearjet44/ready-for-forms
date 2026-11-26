// Fake duty-assignment letters, generated at test time. Fake names only (A. Testpilot etc.);
// never real crew or real assignments.
import { inflateRawSync } from 'node:zlib';
import { degrees, PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createZipWriter } from '../../src/zip.js';

export const FAKE_PILOTS = ['A. Testpilot', 'B. Samplecopilot', 'C. Fakeaviator', 'D. Mockflyer', 'E. Placeholder'];

/** A Word-export-like letter: letterhead, body text and a signature line on the last page. */
export async function fakeLetterPdf({ pilot = 'A. Testpilot', pages = 1, size = [612, 792], rotate = 0, assignment = 'Reserve, 2026-12-01 to 2026-12-04' } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.TimesRomanBold);
  doc.setTitle(`Duty assignment (FAKE) - ${pilot}`);
  doc.setProducer('Microsoft Word (fake fixture)');
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage(size);
    if (rotate) page.setRotation(degrees(rotate));
    const [w, h] = size;
    page.drawText('AB JETS - FAKE TEST LETTERHEAD', { x: 72, y: h - 72, size: 14, font: bold });
    page.drawText(`Duty Assignment (test data) - page ${i + 1} of ${pages}`, { x: 72, y: h - 100, size: 11, font });
    page.drawText(`To: ${pilot}`, { x: 72, y: h - 140, size: 12, font });
    page.drawText(`Assignment: ${assignment}`, { x: 72, y: h - 160, size: 12, font });
    page.drawText('This is a generated fixture. It is not a real duty assignment.', { x: 72, y: h - 190, size: 11, font, color: rgb(0.3, 0.3, 0.3) });
    if (i === pages - 1) {
      page.drawLine({ start: { x: 72, y: 150 }, end: { x: 300, y: 150 }, thickness: 0.7 });
      page.drawText('Chief Pilot (fake)', { x: 72, y: 136, size: 10, font });
      page.drawText(`${w}x${h}`, { x: w - 120, y: 40, size: 8, font });
    }
  }
  return Buffer.from(await doc.save());
}

/** Bytes shaped like a .docx (a ZIP with Word's part names). */
export function fakeDocx() {
  const zip = createZipWriter();
  return Buffer.concat([
    zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    zip.file('word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Fake letter for A. Testpilot</w:t></w:r></w:p></w:body></w:document>'),
    zip.end(),
  ]);
}

/** Read a ZIP produced by createZipWriter (central directory, store/deflate). */
export function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x0800 ? 'utf8' : 'latin1');
    const localNameLen = buf.readUInt16LE(offset + 26);
    const localExtraLen = buf.readUInt16LE(offset + 28);
    const start = offset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(start, start + csize);
    entries.push({ name, data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw), crc: buf.readUInt32LE(p + 16) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Minimal RFC 4180 parser for the manifest. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') row.push(cell), (cell = '');
    else if (ch === '\r' && s[i + 1] === '\n') row.push(cell), rows.push(row), (row = []), (cell = ''), i++;
    else cell += ch;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
}

/** pdf-lib image draws (`1 0 0 1 x y cm … w 0 0 h 0 0 cm … /Name Do`), in the enclosing visual frame. */
export function imageDraws(content) {
  const re = /1 0 0 1 (-?[\d.]+) (-?[\d.]+) cm\n1 0 0 1 0 0 cm\n(-?[\d.]+) 0 0 (-?[\d.]+) 0 0 cm\n1 0 0 1 0 0 cm\n\/(\S+) Do/g;
  return [...content.matchAll(re)].map((m) => ({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]), name: m[5] }));
}

/** Frame matrices pushed by the batch stamper: `q\n<a> <b> <c> <d> <e> <f> cm`. */
export const frameMatrices = (content) => [...content.matchAll(/^q\n(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) cm$/gm)].map((m) => m.slice(1, 7).map(Number));
