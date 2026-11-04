import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream, PDFArray, PDFDict } from 'pdf-lib';

/** Decoded content-stream text of page `index` (all streams concatenated). */
export async function pageContent(bytes, index = 0) {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(index);
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
  return streams
    .map((s) => {
      if (!(s instanceof PDFRawStream)) return Buffer.from(s.getContents()).toString('latin1');
      const filter = s.dict.get(PDFName.of('Filter'));
      const raw = Buffer.from(s.contents);
      return (filter && filter.toString() === '/FlateDecode' ? inflateSync(raw) : raw).toString('latin1');
    })
    .join('\n');
}

/** pdf-lib writes standard-font text as hex WinAnsi strings, e.g. <4B544542> for KTEB. */
export const hexText = (s) => `<${Buffer.from(s, 'latin1').toString('hex').toUpperCase()}>`;

export async function imageCount(bytes, index = 0) {
  const doc = await PDFDocument.load(bytes);
  const resources = doc.getPage(index).node.Resources();
  const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (!xobjects) return 0;
  return xobjects.keys().filter((k) => {
    const obj = doc.context.lookup(xobjects.get(k));
    return obj?.dict?.get(PDFName.of('Subtype'))?.toString() === '/Image';
  }).length;
}

/**
 * Centres of ellipses drawn by pdf-lib's drawEllipse: the path starts at (cx - rx, cy) and the
 * first Bezier segment ends at (cx, cy - ry).
 */
export function ellipseCenters(content) {
  const re = /(-?[\d.]+) (-?[\d.]+) m\n(?:-?[\d.]+ ){4}(-?[\d.]+) -?[\d.]+ c\n/g;
  const r = (n) => Math.round(Number(n) * 10) / 10;
  return [...content.matchAll(re)].map((m) => ({ cx: r(m[3]), cy: r(m[2]) }));
}

export const silentLogger = { info() {}, warn() {}, error() {}, log() {} };
