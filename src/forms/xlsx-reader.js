// Zero-dependency .xlsx (OOXML SpreadsheetML) reader using Node built-ins only.
// Supports stored/deflated ZIP entries (including data-descriptor streams),
// XXE-safe XML parsing, shared strings, styles/number formats, defined names,
// and two-pass shared formula expansion.

import { inflateRawSync } from 'node:zlib';

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxArchiveBytes: 15 * 1024 * 1024,
  maxEntries: 500,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
});

const BUILTIN_NUM_FMTS = Object.freeze({
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  14: 'mm-dd-yy',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
});

/**
 * Read entries from a ZIP archive buffer using Central Directory metadata.
 * Enforces archive, entry count, per-entry, and total uncompressed size caps.
 */
export function readZipEntries(buffer, limits = {}) {
  const opts = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

  if (buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw new Error('Legacy binary .xls or encrypted Office files are not supported; save the workbook as an unencrypted .xlsx file.');
  }
  if (buf.length > opts.maxArchiveBytes) {
    throw new Error(`Workbook archive exceeds ${opts.maxArchiveBytes} byte limit`);
  }
  if (buf.length < 22) {
    throw new Error('Invalid .xlsx archive: file is too small to be a ZIP');
  }

  // Locate End of Central Directory (EOCD) scanning backwards up to 65,557 bytes.
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid .xlsx archive: End of Central Directory not found');
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdDisk = buf.readUInt16LE(eocdOffset + 6);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error('Multi-disk ZIP archives are not supported');
  }
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('ZIP64 archives are not supported');
  }
  if (entryCount > opts.maxEntries) {
    throw new Error(`Workbook archive exceeds ${opts.maxEntries} entry limit`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid .xlsx archive: Central Directory extends past EOCD');
  }

  const entries = new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== ZIP_CD_SIG) {
      throw new Error('Invalid .xlsx archive: malformed Central Directory header');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('ZIP64 entry metadata is not supported');
    }
    if (uncompressedSize > opts.maxEntryBytes) {
      throw new Error(`ZIP entry exceeds ${opts.maxEntryBytes} byte limit`);
    }

    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error('Invalid .xlsx archive: Central Directory entry out of bounds');
    }
    const rawName = buf.toString('utf8', pos + 46, nameEnd).replace(/\\/g, '/');
    pos = nameEnd + extraLen + commentLen;

    if (rawName.startsWith('/') || rawName.split('/').includes('..')) {
      throw new Error(`Unsafe ZIP entry path "${rawName}"`);
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_SIG) {
      throw new Error(`Invalid local header for ZIP entry "${rawName}"`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP entry "${rawName}" data extends past Central Directory`);
    }

    if (rawName.endsWith('/')) continue;

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressedSlice);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressedSlice, { maxOutputLength: opts.maxEntryBytes });
      } catch (err) {
        throw new Error(`Failed to inflate ZIP entry "${rawName}": ${err.message}`);
      }
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${rawName}"`);
    }

    if (data.length > opts.maxEntryBytes) {
      throw new Error(`ZIP entry "${rawName}" exceeds ${opts.maxEntryBytes} byte limit`);
    }
    totalUncompressed += data.length;
    if (totalUncompressed > opts.maxTotalBytes) {
      throw new Error(`Workbook uncompressed size exceeds ${opts.maxTotalBytes} byte limit`);
    }

    entries.set(rawName, data);
  }

  return entries;
}

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Decode standard XML entities and numeric character references in a single pass. */
export function decodeXmlEntities(text) {
  if (!text || !text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, code) => {
    if (code[0] === '#') {
      const cp = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED_ENTITIES[code] ?? m;
  });
}

function localNameOf(tag) {
  const idx = tag.indexOf(':');
  return idx === -1 ? tag : tag.slice(idx + 1);
}

function parseXmlAttrs(attrSrc) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrSrc)) !== null) {
    const name = m[1];
    const val = decodeXmlEntities(m[2] !== undefined ? m[2] : m[3]);
    attrs[name] = val;
    const local = localNameOf(name);
    if (local !== name && attrs[local] === undefined) attrs[local] = val;
  }
  return attrs;
}

/**
 * Lightweight, XXE-safe XML parser returning `{ tag, localName, attrs, children, text }`.
 * Rejects DOCTYPE and ENTITY declarations.
 */
export function parseXml(xmlText) {
  const src = String(xmlText || '').replace(/^\uFEFF/, '');
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(src)) {
    throw new Error('XML DOCTYPE and ENTITY declarations are disallowed');
  }

  const root = { tag: '#root', localName: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      stack[stack.length - 1].text += decodeXmlEntities(src.slice(i));
      break;
    }
    if (lt > i) {
      stack[stack.length - 1].text += decodeXmlEntities(src.slice(i, lt));
    }

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      if (end === -1) throw new Error('Malformed XML comment');
      i = end + 3;
      continue;
    }
    if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      if (end === -1) throw new Error('Malformed XML processing instruction');
      i = end + 2;
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) throw new Error('Malformed XML CDATA section');
      stack[stack.length - 1].text += src.slice(lt + 9, end);
      i = end + 3;
      continue;
    }

    // Find tag end '>' outside quotes
    let gt = -1;
    let quote = null;
    for (let j = lt + 1; j < src.length; j++) {
      const ch = src[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }
    if (gt === -1) throw new Error('Malformed XML tag');

    const inner = src.slice(lt + 1, gt).trim();
    i = gt + 1;

    if (!inner) continue;
    if (inner.startsWith('/')) {
      const closeTag = inner.slice(1).trim();
      if (stack.length <= 1) throw new Error(`Unexpected closing XML tag </${closeTag}>`);
      const top = stack.pop();
      if (top.tag !== closeTag && top.localName !== localNameOf(closeTag)) {
        throw new Error(`Mismatched XML tag </${closeTag}> for <${top.tag}>`);
      }
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const body = selfClosing ? inner.slice(0, -1).trim() : inner;
    const spaceIdx = body.search(/\s/);
    const tag = spaceIdx === -1 ? body : body.slice(0, spaceIdx);
    const attrSrc = spaceIdx === -1 ? '' : body.slice(spaceIdx + 1);
    const node = {
      tag,
      localName: localNameOf(tag),
      attrs: attrSrc ? parseXmlAttrs(attrSrc) : {},
      children: [],
      text: '',
    };
    stack[stack.length - 1].children.push(node);
    if (!selfClosing) stack.push(node);
  }

  if (stack.length !== 1) {
    throw new Error(`Unclosed XML tag <${stack[stack.length - 1].tag}>`);
  }
  return root.children[0] || root;
}

function findChild(node, localName) {
  return node?.children?.find((c) => c.localName === localName) || null;
}

function findChildren(node, localName) {
  return node?.children?.filter((c) => c.localName === localName) || [];
}

/** Convert 1-based column letters (`A` -> 1, `AA` -> 27) to a 1-based column index. */
export function colLettersToIndex(letters) {
  const s = String(letters || '').trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(s)) return null;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    n = n * 26 + (s.charCodeAt(i) - 64);
  }
  return n;
}

/** Convert a 1-based column index (`1` -> `A`, `27` -> `AA`) to column letters. */
export function indexToColLetters(index) {
  if (!Number.isInteger(index) || index < 1) return null;
  let n = index;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * Parse an A1 cell reference (with optional sheet prefix and `$` anchors).
 * Returns `{ sheet, col, row, colAbs, rowAbs, address }` or `null`.
 */
export function parseCellRef(ref) {
  if (typeof ref !== 'string') return null;
  const s = ref.trim();
  const m = /^(?:(?:'((?:[^']|'')+)'|([A-Za-z0-9_.-]+))!)?(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)$/.exec(s);
  if (!m) return null;
  const sheet = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2] || null;
  const colAbs = m[3] === '$';
  const colLetters = m[4].toUpperCase();
  const rowAbs = m[5] === '$';
  const row = Number(m[6]);
  const col = colLettersToIndex(colLetters);
  if (!col || !Number.isSafeInteger(row)) return null;
  return {
    sheet,
    col,
    row,
    colAbs,
    rowAbs,
    address: `${colLetters}${row}`,
  };
}

/** Expand an A1 range (`startRef`..`endRef`) in row-major order. */
export function expandCellRange(startRef, endRef, { maxCells = 10000 } = {}) {
  const a = typeof startRef === 'string' ? parseCellRef(startRef) : startRef;
  const b = typeof endRef === 'string' ? parseCellRef(endRef) : endRef;
  if (!a || !b) throw new Error(`Invalid cell range: ${startRef}:${endRef}`);

  const c0 = Math.min(a.col, b.col);
  const c1 = Math.max(a.col, b.col);
  const r0 = Math.min(a.row, b.row);
  const r1 = Math.max(a.row, b.row);
  const count = (c1 - c0 + 1) * (r1 - r0 + 1);
  if (count > maxCells) {
    throw new Error(`Cell range ${a.address}:${b.address} has ${count} cells (max ${maxCells})`);
  }

  const out = [];
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      out.push({ col: c, row: r, address: `${indexToColLetters(c)}${r}` });
    }
  }
  return out;
}

/**
 * Token-aware Excel shared formula shifter.
 * Shifts relative column/row references by `(colDelta, rowDelta)` while preserving
 * `$` anchors, string literals, function names, and sheet prefixes.
 */
export function shiftExcelFormula(formula, colDelta, rowDelta) {
  if (!colDelta && !rowDelta) return formula;
  const src = String(formula || '');
  let out = '';
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    // String literal "..." with "" escapes
    if (ch === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') j += 2;
          else {
            j++;
            break;
          }
        } else {
          j++;
        }
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }

    // Quoted sheet prefix 'Sheet Name'!
    if (ch === "'") {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") j += 2;
          else {
            j++;
            break;
          }
        } else {
          j++;
        }
      }
      if (src[j] === '!') j++;
      out += src.slice(i, j);
      i = j;
      continue;
    }

    // Potential cell reference or identifier/function/unquoted sheet name
    if (ch === '$' || /[A-Za-z]/.test(ch)) {
      const rest = src.slice(i);
      // Unquoted sheet prefix Sheet1!
      const sheetM = /^([A-Za-z0-9_.-]+!)/.exec(rest);
      if (sheetM) {
        out += sheetM[1];
        i += sheetM[1].length;
        continue;
      }

      // Cell ref: optional $, 1-3 letters, optional $, digits, NOT followed by letter/digit/_/./(
      const refM = /^(\$?)([A-Za-z]{1,3})(\$?)([1-9]\d*)(?![A-Za-z0-9_.(])/.exec(rest);
      if (refM) {
        // Ensure we didn't land in the middle of an identifier (e.g. "leg1_a" -> "1" wouldn't start here,
        // but "A1B" is rejected by negative lookahead; also check previous char isn't identifier char).
        const prev = i > 0 ? src[i - 1] : '';
        if (!/[A-Za-z0-9_.]/.test(prev)) {
          const colAbs = refM[1] === '$';
          const rowAbs = refM[3] === '$';
          const col = colLettersToIndex(refM[2]);
          const row = Number(refM[4]);
          if (col && col <= 16384 && row <= 1048576) {
            const nextCol = colAbs ? col : col + colDelta;
            const nextRow = rowAbs ? row : row + rowDelta;
            if (nextCol < 1 || nextRow < 1) {
              out += '#REF!';
            } else {
              out += `${colAbs ? '$' : ''}${indexToColLetters(nextCol)}${rowAbs ? '$' : ''}${nextRow}`;
            }
            i += refM[0].length;
            continue;
          }
        }
      }

      // General identifier token
      const idM = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest);
      if (idM) {
        out += idM[0];
        i += idM[0].length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Classify an Excel number format code into `{ kind, format?, precision? }`.
 */
export function classifyNumberFormat(formatCode) {
  const raw = String(formatCode || 'General').trim();
  if (!raw || raw.toLowerCase() === 'general' || raw === '@') {
    return { kind: 'general' };
  }

  // Extract positive section (first section outside quotes)
  let posSection = '';
  let inQuote = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && ch === ';') break;
    if (!inQuote) posSection += ch;
  }

  // Strip [Color], [$-409], _x, *x, but inspect elapsed time [h]/[m]/[s] first
  const hasElapsedTime = /\[(?:h+|m+|s+)\]/i.test(posSection);
  const cleaned = posSection
    .replace(/\[[^\]]*\]/g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .trim();

  if (hasElapsedTime) {
    return { kind: 'time', format: 'hh:mm' };
  }

  const lower = cleaned.toLowerCase();
  const hasDateTokens = /(?:y+|d{1,4}|mmm+)/.test(lower);
  const hasTimeTokens = /(?:h+|s+|am\/pm|a\/p)/.test(lower) || /\bm+\b/.test(lower) && lower.includes(':');

  if (hasDateTokens) {
    return { kind: 'date' };
  }
  if (hasTimeTokens) {
    return { kind: 'time', format: 'hh:mm' };
  }

  // Numeric format: count decimal places after '.'
  const dotIdx = cleaned.indexOf('.');
  if (dotIdx !== -1) {
    const frac = cleaned.slice(dotIdx + 1);
    const digits = (frac.match(/[0#?]/g) || []).length;
    return { kind: 'number', format: 'decimal', precision: Math.min(6, Math.max(0, digits)) };
  }
  if (/[0#?]/.test(cleaned)) {
    return { kind: 'number', format: 'decimal', precision: 0 };
  }

  return { kind: 'general' };
}

function parseStyles(entries) {
  const buf = entries.get('xl/styles.xml');
  const customFmts = new Map();
  const xfs = [];
  if (!buf) return { customFmts, xfs };

  const root = parseXml(buf.toString('utf8'));
  const numFmtsNode = findChild(root, 'numFmts');
  for (const nf of findChildren(numFmtsNode, 'numFmt')) {
    const id = Number(nf.attrs.numFmtId);
    if (Number.isInteger(id) && nf.attrs.formatCode !== undefined) {
      customFmts.set(id, nf.attrs.formatCode);
    }
  }

  const cellXfsNode = findChild(root, 'cellXfs');
  for (const xf of findChildren(cellXfsNode, 'xf')) {
    const numFmtId = Number(xf.attrs.numFmtId || 0);
    const formatCode = customFmts.get(numFmtId) ?? BUILTIN_NUM_FMTS[numFmtId] ?? 'General';
    xfs.push({
      numFmtId,
      formatCode,
      ...classifyNumberFormat(formatCode),
    });
  }

  return { customFmts, xfs };
}

function extractSiText(siNode) {
  const directT = findChildren(siNode, 't');
  const runs = findChildren(siNode, 'r');
  if (runs.length) {
    return runs
      .map((r) => findChildren(r, 't').map((t) => t.text).join(''))
      .join('');
  }
  return directT.map((t) => t.text).join('');
}

function parseSharedStrings(entries) {
  const buf = entries.get('xl/sharedStrings.xml');
  if (!buf) return [];
  const root = parseXml(buf.toString('utf8'));
  return findChildren(root, 'si').map(extractSiText);
}

function normalizeTargetPath(target) {
  const clean = String(target || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return '';
  if (clean.startsWith('xl/')) return clean;
  return `xl/${clean}`;
}

function parseWorkbookAndRels(entries) {
  const wbBuf = entries.get('xl/workbook.xml');
  if (!wbBuf) throw new Error('Invalid .xlsx workbook: xl/workbook.xml not found');
  const wbRoot = parseXml(wbBuf.toString('utf8'));

  const relsBuf = entries.get('xl/_rels/workbook.xml.rels');
  const rels = new Map();
  if (relsBuf) {
    const relsRoot = parseXml(relsBuf.toString('utf8'));
    for (const rel of findChildren(relsRoot, 'Relationship')) {
      if (rel.attrs.Id && rel.attrs.Target) {
        rels.set(rel.attrs.Id, normalizeTargetPath(rel.attrs.Target));
      }
    }
  }

  const sheetsNode = findChild(wbRoot, 'sheets');
  const sheetDefs = findChildren(sheetsNode, 'sheet').map((s, idx) => {
    const rid = s.attrs['r:id'] || s.attrs.id;
    const path = rels.get(rid) || `xl/worksheets/sheet${idx + 1}.xml`;
    return {
      name: s.attrs.name || `Sheet${idx + 1}`,
      sheetId: Number(s.attrs.sheetId || idx + 1),
      rid,
      path,
    };
  });

  const definedNames = [];
  const namesNode = findChild(wbRoot, 'definedNames');
  for (const dn of findChildren(namesNode, 'definedName')) {
    const name = dn.attrs.name;
    if (!name || name.startsWith('_xlnm.')) continue;
    definedNames.push({
      name,
      formula: dn.text.trim(),
      localSheetId: dn.attrs.localSheetId !== undefined ? Number(dn.attrs.localSheetId) : null,
    });
  }

  return { sheetDefs, definedNames };
}

function cleanFormulaText(raw) {
  let s = String(raw || '').trim();
  if (s.startsWith('{') && s.endsWith('}')) s = s.slice(1, -1).trim();
  if (s.startsWith('=')) s = s.slice(1).trim();
  return s;
}

function parseWorksheet(sheetDef, xmlBuf, sharedStrings, styles) {
  const root = parseXml(xmlBuf.toString('utf8'));
  const sheetData = findChild(root, 'sheetData');
  const cells = new Map();
  const sharedMasters = new Map();
  const sharedFollowers = [];
  let maxRow = 0;
  let maxCol = 0;

  let nextRowNum = 1;
  for (const rowNode of findChildren(sheetData, 'row')) {
    const rowNum = rowNode.attrs.r ? Number(rowNode.attrs.r) : nextRowNum;
    nextRowNum = rowNum + 1;
    let nextColNum = 1;

    for (const cNode of findChildren(rowNode, 'c')) {
      let col;
      let row;
      let address;
      if (cNode.attrs.r) {
        const parsed = parseCellRef(cNode.attrs.r);
        if (!parsed) continue;
        col = parsed.col;
        row = parsed.row;
        address = parsed.address;
        nextColNum = col + 1;
      } else {
        col = nextColNum++;
        row = rowNum;
        address = `${indexToColLetters(col)}${row}`;
      }

      maxRow = Math.max(maxRow, row);
      maxCol = Math.max(maxCol, col);

      const styleIdx = cNode.attrs.s !== undefined ? Number(cNode.attrs.s) : null;
      const styleInfo = styleIdx !== null && styles.xfs[styleIdx] ? styles.xfs[styleIdx] : { kind: 'general' };
      const cellType = cNode.attrs.t || 'n';

      const vNode = findChild(cNode, 'v');
      const isNode = findChild(cNode, 'is');
      const fNode = findChild(cNode, 'f');

      let value = null;
      if (cellType === 'inlineStr' && isNode) {
        value = extractSiText(isNode);
      } else if (vNode) {
        const rawV = vNode.text;
        if (cellType === 's') {
          const idx = Number(rawV);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : '';
        } else if (cellType === 'b') {
          value = rawV.trim() === '1' || rawV.trim().toLowerCase() === 'true';
        } else if (cellType === 'str' || cellType === 'e') {
          value = rawV;
        } else {
          const num = Number(rawV);
          value = rawV.trim() !== '' && Number.isFinite(num) ? num : rawV;
        }
      }

      let formula = null;
      if (fNode) {
        const fType = fNode.attrs.t || 'normal';
        const si = fNode.attrs.si;
        const cleaned = cleanFormulaText(fNode.text);
        if (fType === 'shared' && si !== undefined) {
          if (cleaned) {
            formula = cleaned;
            sharedMasters.set(si, { col, row, formula: cleaned });
          } else {
            sharedFollowers.push({ address, col, row, si });
          }
        } else if (cleaned) {
          formula = cleaned;
        }
      }

      cells.set(address, {
        address,
        col,
        row,
        value,
        formula,
        cellType,
        styleIdx,
        numberFormat: styleInfo,
      });
    }
  }

  // Pass 2: expand shared formula followers
  for (const follower of sharedFollowers) {
    const master = sharedMasters.get(follower.si);
    if (!master) continue;
    const cell = cells.get(follower.address);
    if (cell) {
      cell.formula = shiftExcelFormula(master.formula, follower.col - master.col, follower.row - master.row);
    }
  }

  return {
    name: sheetDef.name,
    sheetId: sheetDef.sheetId,
    cells,
    maxRow,
    maxCol,
  };
}

/**
 * Parse an `.xlsx` workbook buffer into sheets, cell maps, defined names, and styles.
 */
export function readXlsx(buffer, limits = {}) {
  const entries = readZipEntries(buffer, limits);
  const styles = parseStyles(entries);
  const sharedStrings = parseSharedStrings(entries);
  const { sheetDefs, definedNames } = parseWorkbookAndRels(entries);

  const sheets = [];
  for (const def of sheetDefs) {
    const xmlBuf = entries.get(def.path);
    if (!xmlBuf) {
      throw new Error(`Worksheet "${def.name}" XML not found at "${def.path}"`);
    }
    sheets.push(parseWorksheet(def, xmlBuf, sharedStrings, styles));
  }

  return { sheets, definedNames, styles };
}
