import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const PAGE_W = 612;
const PAGE_H = 792;
const MARGIN = 48;
const CONTENT_W = PAGE_W - MARGIN * 2;

const DARK_INK = rgb(0.08, 0.12, 0.19);
const MUTED_INK = rgb(0.35, 0.42, 0.52);
const ACCENT = rgb(0.12, 0.44, 0.78);
const SKIP_GRAY = rgb(0.48, 0.54, 0.62);
const BORDER = rgb(0.78, 0.83, 0.89);
const BOX_BG = rgb(0.96, 0.97, 0.99);

function buildSanitizer(font) {
  const charset = new Set(font.getCharacterSet());
  return (raw) =>
    [...String(raw ?? '')
      .replace(/\r?\n+/g, ' ')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201c\u201d]/g, '"')
      .replace(/\u2022/g, '*')
      .replace(/\u2026/g, '...')]
      .map((ch) => (charset.has(ch.codePointAt(0)) ? ch : '?'))
      .join('');
}

function wrapText(text, font, size, maxWidth) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (!words.length) return ['-'];
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = word;
    while (font.widthOfTextAtSize(line, size) > maxWidth) {
      let cut = line.length - 1;
      while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > maxWidth) cut--;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * Append a non-editable Electronic Signature Certificate page (plus continuation pages
 * if needed) to an already rendered and flattened PDF, and set meaningful PDF Author/Producer metadata.
 */
export async function appendSignatureCertificate(
  pdfBytes,
  {
    formTitle = '',
    formId = '',
    formVersion = 1,
    recordId = null,
    serial = null,
    baseUrl = '',
    certified = false,
    entries = [],
    now = new Date(),
  } = {},
) {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const helvBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const clean = buildSanitizer(helv);
  const cleanMono = buildSanitizer(mono);

  const safeEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  let page = doc.addPage([PAGE_W, PAGE_H]);
  let y = PAGE_H - MARGIN;

  const drawPageHeader = (continued = false) => {
    y = PAGE_H - MARGIN;
    page.drawText(
      clean(continued ? 'Electronic Signature Certificate (Continued)' : 'Electronic Signature Certificate'),
      { x: MARGIN, y: y - 16, size: 15, font: helvBold, color: DARK_INK },
    );
    page.drawText(clean('Ready 4 Forms - Verified Submission Evidence'), {
      x: MARGIN,
      y: y - 31,
      size: 9.5,
      font: helv,
      color: MUTED_INK,
    });
    page.drawLine({
      start: { x: MARGIN, y: y - 39 },
      end: { x: PAGE_W - MARGIN, y: y - 39 },
      thickness: 1,
      color: BORDER,
    });
    y -= 54;
  };

  const drawFooter = (p) => {
    const note = certified
      ? 'Form fields are flattened and non-editable. This PDF is sealed with an embedded certifying digital signature (no changes allowed). ' +
        'The authoritative document hash is stored on the server only; upload this file at the Verify At link in Records to confirm authenticity and view the audit trail.'
      : 'Form fields are flattened and non-editable. The authoritative document hash is stored on the server only. ' +
        'Upload this file at the Verify At link in Records to confirm authenticity and view the audit trail.';
    const lines = wrapText(clean(note), helv, 8, CONTENT_W);
    const lineH = 10;
    const topLineY = MARGIN + 4 + (lines.length - 1) * lineH;
    p.drawLine({
      start: { x: MARGIN, y: topLineY + 12 },
      end: { x: PAGE_W - MARGIN, y: topLineY + 12 },
      thickness: 0.6,
      color: BORDER,
    });
    lines.forEach((line, i) => {
      p.drawText(line, { x: MARGIN, y: topLineY - i * lineH, size: 8, font: helv, color: MUTED_INK });
    });
  };

  drawPageHeader(false);

  // Document summary block
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const verifyPath = recordId != null ? `/records/?record=${recordId}` : '/records/';
  const verifyRef = cleanBase ? `${cleanBase}${verifyPath}` : `Workspace Records (${verifyPath})`;
  const summaryRows = [
    ['Form', `${formTitle || formId || 'Signed Form'} (${formId || 'form'} v${formVersion || 1})`, false],
    ['Verification ID', recordId != null ? `#${recordId}` : 'Pending (no database)', false],
    ...(serial ? [['Serial No.', String(serial), false]] : []),
    ['Verify At', verifyRef, false],
  ];

  const summaryLineH = 15;
  const summaryH = summaryRows.length * summaryLineH + 18;
  page.drawRectangle({
    x: MARGIN,
    y: y - summaryH,
    width: CONTENT_W,
    height: summaryH,
    color: BOX_BG,
    borderColor: BORDER,
    borderWidth: 0.8,
  });

  let sy = y - 15;
  const labelW = 112;
  for (const [k, v, isMono] of summaryRows) {
    page.drawText(clean(k), { x: MARGIN + 12, y: sy, size: 8.5, font: helvBold, color: MUTED_INK });
    const valFont = isMono ? mono : helv;
    const valSize = isMono ? 7.8 : 9;
    const valLines = wrapText(isMono ? cleanMono(v) : clean(v), valFont, valSize, CONTENT_W - labelW - 22);
    page.drawText(valLines[0], { x: MARGIN + labelW, y: sy, size: valSize, font: valFont, color: DARK_INK });
    sy -= summaryLineH;
  }

  y -= summaryH + 18;
  page.drawText(clean('Signatures & Signing Evidence'), {
    x: MARGIN,
    y,
    size: 11,
    font: helvBold,
    color: DARK_INK,
  });
  y -= 14;

  const minBottomY = MARGIN + 46;

  for (const entry of safeEntries) {
    const isSkipped = entry.kind === 'skipped';
    const signerDisplay = entry.signerEmail
      ? `${entry.signerName || 'Unknown'} <${entry.signerEmail}>`
      : entry.signerName || 'Unknown';
    const intentLines = entry.intent ? wrapText(clean(entry.intent), helv, 8.8, CONTENT_W - labelW - 24) : [];

    const rows = [
      ['Signer', signerDisplay, false, null],
      ['Signed At (UTC)', entry.signedAt || '-', false, null],
      ['Method', entry.method || (isSkipped ? 'Stage skipped' : 'Authenticated session'), false, null],
      ...(intentLines.length ? [['Intent', null, false, intentLines]] : []),
      ...(entry.signatureSha256 ? [['Signature SHA-256', String(entry.signatureSha256), true, null]] : []),
      ...(entry.stageHash ? [['Stage Hash', String(entry.stageHash), true, null]] : []),
    ];

    const headerLines = entry.stageTitle ? 1 : 0;
    const totalSubLines = rows.reduce((sum, r) => sum + (r[3] ? r[3].length : 1), 0);
    const boxH = (headerLines ? 20 : 6) + totalSubLines * 14 + 12;

    if (y - boxH < minBottomY) {
      drawFooter(page);
      page = doc.addPage([PAGE_W, PAGE_H]);
      drawPageHeader(true);
    }

    page.drawRectangle({
      x: MARGIN,
      y: y - boxH,
      width: CONTENT_W,
      height: boxH,
      color: BOX_BG,
      borderColor: BORDER,
      borderWidth: 0.8,
    });
    page.drawRectangle({
      x: MARGIN,
      y: y - boxH,
      width: 3.5,
      height: boxH,
      color: isSkipped ? SKIP_GRAY : ACCENT,
    });

    let ey = y - 16;
    if (entry.stageTitle) {
      const stageHeading = isSkipped ? `${entry.stageTitle} (Skipped)` : entry.stageTitle;
      page.drawText(clean(stageHeading), { x: MARGIN + 12, y: ey, size: 9.5, font: helvBold, color: DARK_INK });
      ey -= 16;
    }

    for (const [k, v, isMono, preWrapped] of rows) {
      page.drawText(clean(k), { x: MARGIN + 12, y: ey, size: 8.5, font: helvBold, color: MUTED_INK });
      if (preWrapped) {
        for (const line of preWrapped) {
          page.drawText(line, { x: MARGIN + labelW, y: ey, size: 8.8, font: helv, color: DARK_INK });
          ey -= 13;
        }
        ey -= 1;
      } else {
        const valFont = isMono ? mono : helv;
        const valSize = isMono ? 7.6 : 8.8;
        const text = isMono ? cleanMono(v) : clean(v);
        const lines = wrapText(text, valFont, valSize, CONTENT_W - labelW - 24);
        page.drawText(lines[0], { x: MARGIN + labelW, y: ey, size: valSize, font: valFont, color: DARK_INK });
        ey -= 14;
      }
    }

    y -= boxH + 10;
  }

  drawFooter(page);

  const signedEntries = safeEntries.filter((e) => e.kind !== 'skipped' && e.signerName);
  const primarySigner = signedEntries.at(-1)?.signerName || safeEntries.find((e) => e.signerName)?.signerName || 'Ready 4 Forms';
  doc.setAuthor(clean(primarySigner));
  doc.setProducer('Ready 4 Forms');
  doc.setSubject(clean(`Signed ${formTitle || formId || 'Document'} - Ready 4 Forms`));
  doc.setModificationDate(now instanceof Date ? now : new Date(now));

  return Buffer.from(await doc.save());
}
