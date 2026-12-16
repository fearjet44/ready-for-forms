import { signedFilename, uniqueZipFilename } from './pdf.js';

export const MANIFEST_COLUMNS = [
  'position',
  'serial',
  'status',
  'note',
  'original_filename',
  'original_sha256',
  'signed_filename',
  'signed_sha256',
  'signer',
  'signed_at_utc',
  'voided_serials',
];

/** RFC 4180 quoting, plus a leading ' on text a spreadsheet would run as a formula. */
export function csvCell(value, { text = false } = {}) {
  let s = value == null ? '' : String(value);
  if (text && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const utc = (iso) => (iso ? new Date(iso).toISOString().replace(/\.\d{3}Z$/, 'Z') : '');

/**
 * manifest.csv for a batch ZIP: one row per uploaded document, in upload order. Unsigned
 * documents are listed (status "unsigned") even though their PDFs are not in the ZIP.
 * `voided` maps document id to the serials voided for it (stamp failures, interrupted signing).
 */
export function manifestCsv(documents, voided = new Map(), { serialEnabled = true } = {}) {
  const usedNames = new Set();
  const rows = documents.map((d) => {
    const signed = d.status === 'signed';
    const serialVoided = serialEnabled && signed && !d.serial;
    const manifestStatus = !signed ? 'unsigned' : serialVoided ? 'void' : 'signed';
    const manifestNote = !signed ? (d.status === 'skipped' ? 'skipped' : 'not signed') : serialVoided ? 'serial voided' : '';
    const zipEntryName = signed ? uniqueZipFilename(usedNames, signedFilename(d.serial, d.filename, { serialEnabled })) : '';
    return [
      csvCell(d.position),
      csvCell(signed && d.serial ? d.serial : ''),
      csvCell(manifestStatus),
      csvCell(manifestNote),
      csvCell(d.filename, { text: true }),
      csvCell(d.originalSha256),
      csvCell(zipEntryName, { text: true }),
      csvCell(signed ? d.signedSha256 : ''),
      csvCell(signed ? d.signerName : '', { text: true }),
      csvCell(signed ? utc(d.signedAt) : ''),
      csvCell((voided.get(d.id) || []).join('; ')),
    ].join(',');
  });
  return `\uFEFF${[MANIFEST_COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
}
