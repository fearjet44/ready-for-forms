// Import Excel (.xlsx) cell formulas into form.json calculated fields.
// Parses Excel formulas, resolves cell-to-field mappings, translates time/math
// patterns to Ready 4 Forms declarative formulas, and validates the resulting form.

import { expandFieldPattern } from '../../public/formulas.js';
import { validateFormDefinition } from './registry.js';
import { expandCellRange, indexToColLetters, parseCellRef, readXlsx } from './xlsx-reader.js';

const INCOMPATIBLE_WIDGETS = new Set(['signature', 'checkbox', 'choice', 'radio']);

const SUPPORTED_AGGREGATES = new Map([
  ['SUM', 'SUM'],
  ['AVERAGE', 'AVG'],
  ['AVG', 'AVG'],
  ['MIN', 'MIN'],
  ['MAX', 'MAX'],
]);

function normalizeLabel(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanNum(n) {
  const r = Number(n.toFixed(9));
  return Object.is(r, -0) ? 0 : r;
}

// ---------------------------------------------------------------------------
// Excel formula tokenizer and recursive-descent parser
// ---------------------------------------------------------------------------

function tokenizeExcelFormula(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // String literal "..." with "" escape
    if (ch === '"') {
      let val = '';
      let j = i + 1;
      let closed = false;
      while (j < src.length) {
        if (src[j] === '"') {
          if (src[j + 1] === '"') {
            val += '"';
            j += 2;
          } else {
            j++;
            closed = true;
            break;
          }
        } else {
          val += src[j++];
        }
      }
      if (!closed) throw new Error('Unterminated string literal in Excel formula');
      tokens.push({ type: 'STRING', value: val });
      i = j;
      continue;
    }

    // Two-char comparisons
    const two = src.slice(i, i + 2);
    if (two === '<>' || two === '<=' || two === '>=') {
      tokens.push({ type: 'CMP', value: two });
      i += 2;
      continue;
    }
    if (ch === '=' || ch === '<' || ch === '>') {
      tokens.push({ type: 'CMP', value: ch });
      i++;
      continue;
    }

    if ('+-*/^&%():,'.includes(ch)) {
      tokens.push({ type: ch, value: ch });
      i++;
      continue;
    }

    // Excel error literal (#REF!, #DIV/0!, #VALUE!, #NAME?, #N/A, #NUM!, #NULL!)
    if (ch === '#') {
      const errM = /^#(?:REF!|DIV\/0!|VALUE!|NAME\?|N\/A|NUM!|NULL!)/i.exec(src.slice(i));
      if (!errM) throw new Error(`Unsupported Excel error token at "${src.slice(i, i + 10)}"`);
      tokens.push({ type: 'ERROR', value: errM[0].toUpperCase() });
      i += errM[0].length;
      continue;
    }

    // Number literal (integer, decimal, scientific)
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(src[i + 1] || ''))) {
      const numM = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
      if (!numM) throw new Error(`Invalid number at "${src.slice(i, i + 10)}"`);
      tokens.push({ type: 'NUMBER', value: Number(numM[0]) });
      i += numM[0].length;
      continue;
    }

    // Quoted sheet-qualified cell reference: 'Form 1'!$C$15
    if (ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < src.length) {
        if (src[j] === "'") {
          if (src[j + 1] === "'") j += 2;
          else {
            j++;
            closed = true;
            break;
          }
        } else {
          j++;
        }
      }
      if (!closed || src[j] !== '!') {
        throw new Error(`Invalid quoted sheet reference at "${src.slice(i, i + 20)}"`);
      }
      const refM = /^(\$?[A-Za-z]{1,3}\$?[1-9]\d*)/.exec(src.slice(j + 1));
      if (!refM) {
        throw new Error(`Expected cell reference after sheet name at "${src.slice(i, i + 25)}"`);
      }
      const full = src.slice(i, j + 1) + refM[1];
      const parsed = parseCellRef(full);
      if (!parsed) throw new Error(`Invalid cell reference "${full}"`);
      tokens.push({ type: 'REF', value: full, ref: parsed });
      i = j + 1 + refM[1].length;
      continue;
    }

    // Cell reference, sheet!ref, boolean, function name, or defined name
    if (ch === '$' || /[A-Za-z_]/.test(ch)) {
      const rest = src.slice(i);
      const sheetRefM = /^([A-Za-z0-9_.-]+!\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?![A-Za-z0-9_.(])/.exec(rest);
      if (sheetRefM) {
        const parsed = parseCellRef(sheetRefM[1]);
        if (!parsed) throw new Error(`Invalid cell reference "${sheetRefM[1]}"`);
        tokens.push({ type: 'REF', value: sheetRefM[1], ref: parsed });
        i += sheetRefM[1].length;
        continue;
      }

      const refM = /^(\$?[A-Za-z]{1,3}\$?[1-9]\d*)(?![A-Za-z0-9_.(])/.exec(rest);
      if (refM) {
        const parsed = parseCellRef(refM[1]);
        if (parsed && parsed.col <= 16384 && parsed.row <= 1048576) {
          tokens.push({ type: 'REF', value: refM[1], ref: parsed });
          i += refM[1].length;
          continue;
        }
      }

      const idM = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(rest);
      if (idM) {
        const rawId = idM[0];
        const nextCh = src[i + rawId.length] || '';
        const upper = rawId.toUpperCase();
        if ((upper === 'TRUE' || upper === 'FALSE') && nextCh !== '(') {
          tokens.push({ type: 'BOOL', value: upper === 'TRUE' });
        } else {
          tokens.push({ type: 'IDENT', value: rawId });
        }
        i += rawId.length;
        continue;
      }
    }

    throw new Error(`Unexpected character "${ch}" in Excel formula`);
  }
  return tokens;
}

/** Parse an Excel formula string (without leading `=`) into an AST. */
export function parseExcelFormula(src) {
  const cleaned = String(src || '').trim().replace(/^=/, '').trim();
  if (!cleaned) throw new Error('Excel formula is empty');
  const tokens = tokenizeExcelFormula(cleaned);
  let pos = 0;
  const peek = () => tokens[pos] || null;
  const consume = (type) => {
    const t = peek();
    if (!t || (type && t.type !== type)) {
      throw new Error(`Expected ${type || 'token'}, got ${t ? t.value : 'end of formula'}`);
    }
    pos++;
    return t;
  };

  function parseCompare() {
    let left = parseConcat();
    while (peek()?.type === 'CMP') {
      const op = consume('CMP').value;
      left = { type: 'cmp', op, left, right: parseConcat() };
    }
    return left;
  }

  function parseConcat() {
    let left = parseAdd();
    while (peek()?.type === '&') {
      consume('&');
      left = { type: 'binary', op: '&', left, right: parseAdd() };
    }
    return left;
  }

  function parseAdd() {
    let left = parseMul();
    while (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      left = { type: 'binary', op, left, right: parseMul() };
    }
    return left;
  }

  function parseMul() {
    let left = parsePower();
    while (peek() && (peek().type === '*' || peek().type === '/')) {
      const op = consume().type;
      left = { type: 'binary', op, left, right: parsePower() };
    }
    return left;
  }

  function parsePower() {
    let left = parseUnary();
    while (peek()?.type === '^') {
      consume('^');
      left = { type: 'binary', op: '^', left, right: parseUnary() };
    }
    return left;
  }

  function parseUnary() {
    if (peek() && (peek().type === '+' || peek().type === '-')) {
      const op = consume().type;
      return { type: 'unary', op, arg: parseUnary() };
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let node = parseRange();
    while (peek()?.type === '%') {
      consume('%');
      node = { type: 'percent', arg: node };
    }
    return node;
  }

  function parseRange() {
    let left = parsePrimary();
    if (peek()?.type === ':') {
      consume(':');
      const right = parsePrimary();
      return { type: 'range', start: left, end: right };
    }
    return left;
  }

  function parsePrimary() {
    const t = peek();
    if (!t) throw new Error('Unexpected end of Excel formula');
    if (t.type === 'NUMBER') {
      consume();
      return { type: 'number', value: t.value };
    }
    if (t.type === 'STRING') {
      consume();
      return { type: 'string', value: t.value };
    }
    if (t.type === 'BOOL') {
      consume();
      return { type: 'bool', value: t.value };
    }
    if (t.type === 'ERROR') {
      consume();
      return { type: 'error', value: t.value };
    }
    if (t.type === 'REF') {
      consume();
      return { type: 'ref', ref: t.ref, raw: t.value };
    }
    if (t.type === '(') {
      consume('(');
      const inner = parseCompare();
      consume(')');
      return inner;
    }
    if (t.type === 'IDENT') {
      consume('IDENT');
      if (peek()?.type === '(') {
        consume('(');
        const args = [];
        if (peek()?.type !== ')') {
          args.push(parseCompare());
          while (peek()?.type === ',') {
            consume(',');
            args.push(parseCompare());
          }
        }
        consume(')');
        const name = t.value.toUpperCase().replace(/^_XLFN\./, '');
        return { type: 'call', name, args };
      }
      return { type: 'ident', name: t.value };
    }
    throw new Error(`Unexpected token "${t.value}" in Excel formula`);
  }

  const ast = parseCompare();
  if (pos < tokens.length) {
    throw new Error(`Unexpected token "${tokens[pos].value}" in Excel formula`);
  }
  return ast;
}

// ---------------------------------------------------------------------------
// Sheet selection and cell-to-field mapping resolution
// ---------------------------------------------------------------------------

function selectSheet(workbook, sheetName) {
  if (!workbook?.sheets?.length) {
    throw new Error('Workbook contains no worksheets');
  }
  if (!sheetName) {
    return { sheet: workbook.sheets[0], index: 0 };
  }
  const exactIdx = workbook.sheets.findIndex((s) => s.name === sheetName);
  if (exactIdx !== -1) return { sheet: workbook.sheets[exactIdx], index: exactIdx };
  const lower = String(sheetName).toLowerCase();
  const ciIdx = workbook.sheets.findIndex((s) => s.name.toLowerCase() === lower);
  if (ciIdx !== -1) return { sheet: workbook.sheets[ciIdx], index: ciIdx };
  throw new Error(
    `Worksheet "${sheetName}" not found (available: ${workbook.sheets.map((s) => s.name).join(', ')})`,
  );
}

function normalizeMappingEntry(val) {
  if (typeof val === 'string') return { field: val };
  if (val && typeof val === 'object') return { ...val };
  return null;
}

function autoMapSheet(targetSheet, formDef, claimedCells, claimedFields) {
  const discovered = new Map();
  const addMatch = (address, fieldName) => {
    if (claimedCells.has(address) || claimedFields.has(fieldName) || discovered.has(address)) return;
    claimedFields.add(fieldName);
    discovered.set(address, { field: fieldName, source: 'auto' });
  };

  // 1. Grid auto-mapping: detect Leg 1..N header row and row labels on the left
  if (formDef?.grid?.legs && Array.isArray(formDef.grid.rows)) {
    const legCols = new Map(); // legNum -> { col, row }
    let headerRow = null;
    for (const cell of targetSheet.cells.values()) {
      if (typeof cell.value !== 'string') continue;
      const m = /^leg\s*(\d+)$/i.exec(cell.value.trim());
      if (m) {
        const legNum = Number(m[1]);
        if (legNum >= 1 && legNum <= formDef.grid.legs) {
          legCols.set(legNum, { col: cell.col, row: cell.row });
          if (headerRow === null) headerRow = cell.row;
        }
      }
    }

    if (legCols.size > 0) {
      const minLegCol = Math.min(...[...legCols.values()].map((x) => x.col));
      const rowByNormLabel = new Map();
      for (const r of formDef.grid.rows) {
        rowByNormLabel.set(normalizeLabel(r.label), r.row);
        rowByNormLabel.set(normalizeLabel(r.row), r.row);
      }

      const fieldSet = new Set((formDef.fields || []).map((f) => f.name));
      for (const cell of targetSheet.cells.values()) {
        if (cell.col >= minLegCol || typeof cell.value !== 'string') continue;
        const rowId = rowByNormLabel.get(normalizeLabel(cell.value));
        if (!rowId) continue;
        for (const [legNum, pos] of legCols) {
          const fieldName = `leg${legNum}_${rowId}`;
          if (!fieldSet.has(fieldName)) continue;
          const addr = `${indexToColLetters(pos.col)}${cell.row}`;
          addMatch(addr, fieldName);
        }
      }
    }
  }

  // 2. Non-grid field auto-mapping: match cell label immediately left or above
  const nonGrid = (formDef?.fields || []).filter((f) => !f.grid);
  const labelToField = new Map();
  for (const f of nonGrid) {
    if (f.label) labelToField.set(normalizeLabel(f.label), f.name);
    labelToField.set(normalizeLabel(f.name), f.name);
  }

  for (const cell of targetSheet.cells.values()) {
    if (typeof cell.value !== 'string') continue;
    const fieldName = labelToField.get(normalizeLabel(cell.value));
    if (!fieldName || claimedFields.has(fieldName)) continue;

    const right1 = `${indexToColLetters(cell.col + 1)}${cell.row}`;
    const right2 = `${indexToColLetters(cell.col + 2)}${cell.row}`;
    const below = `${indexToColLetters(cell.col)}${cell.row + 1}`;
    const right1Cell = targetSheet.cells.get(right1);
    const right2Cell = targetSheet.cells.get(right2);
    const belowCell = targetSheet.cells.get(below);

    if (right1Cell && (right1Cell.formula || right1Cell.value !== null || right1Cell.styleIdx !== null)) {
      addMatch(right1, fieldName);
    } else if (right2Cell && (!right1Cell || right1Cell.value === ':' || right1Cell.value === null)) {
      addMatch(right2, fieldName);
    } else if (belowCell && (belowCell.formula || belowCell.value !== null || belowCell.styleIdx !== null)) {
      addMatch(below, fieldName);
    }
  }

  return discovered;
}

/**
 * Resolve cell-to-field mappings across 4 composable layers:
 *   1. Explicit mapping (`cells`, `fields`, `grids`)
 *   2. `field.cell` properties on `formDef.fields`
 *   3. Workbook `definedNames` matching field names
 *   4. Optional `autoMap` heuristic
 */
export function resolveCellMapping({ workbook, sheet, formDef, mapping = null, autoMap = false }) {
  const { sheet: targetSheet, index: targetSheetIndex } = selectSheet(workbook, sheet || mapping?.sheet);
  const fields = formDef?.fields || [];
  const fieldsByName = new Map(fields.map((f) => [f.name, f]));
  const fieldsByLowerName = new Map(fields.map((f) => [f.name.toLowerCase(), f]));

  const cellToField = new Map();
  const claimedFields = new Set();
  const unknownFieldTargets = [];

  const bind = (rawRef, entry, source) => {
    const parsed = parseCellRef(rawRef);
    if (!parsed) {
      throw new Error(`Invalid cell reference "${rawRef}" in ${source} mapping`);
    }
    if (parsed.sheet && parsed.sheet !== targetSheet.name) return;
    if (cellToField.has(parsed.address)) return;
    if (!fieldsByName.has(entry.field)) {
      unknownFieldTargets.push({ cell: parsed.address, field: entry.field, source });
      return;
    }
    claimedFields.add(entry.field);
    cellToField.set(parsed.address, {
      field: entry.field,
      format: entry.format,
      precision: entry.precision,
      isTime: entry.isTime,
      source,
    });
  };

  // Layer 1: explicit mapping (cells, fields, grids)
  if (mapping && typeof mapping === 'object') {
    for (const [rawCell, rawTarget] of Object.entries(mapping.cells || {})) {
      const entry = normalizeMappingEntry(rawTarget);
      if (entry?.field) bind(rawCell, entry, 'map');
    }
    for (const [fieldName, rawTarget] of Object.entries(mapping.fields || {})) {
      if (typeof rawTarget === 'string') {
        bind(rawTarget, { field: fieldName }, 'map');
      } else if (rawTarget && typeof rawTarget === 'object' && rawTarget.cell) {
        bind(rawTarget.cell, { ...rawTarget, field: fieldName }, 'map');
      }
    }
    for (const grid of mapping.grids || []) {
      const tpl = grid.template || 'leg{col}_{row}';
      const cols = grid.columns || {};
      const rows = grid.rows || {};
      for (const [colKey, colRef] of Object.entries(cols)) {
        for (const [rowKey, rowRef] of Object.entries(rows)) {
          const isStandard = /^[A-Za-z]{1,3}$/.test(String(colRef)) && /^\d+$/.test(String(rowRef));
          const isTransposed = /^\d+$/.test(String(colRef)) && /^[A-Za-z]{1,3}$/.test(String(rowRef));
          const addr = isStandard
            ? `${String(colRef).toUpperCase()}${rowRef}`
            : isTransposed
              ? `${String(rowRef).toUpperCase()}${colRef}`
              : null;
          if (!addr) {
            throw new Error(`Invalid grid coordinate (${colKey}: ${colRef}, ${rowKey}: ${rowRef})`);
          }
          const fieldName = tpl.replace(/\{col\}/g, colKey).replace(/\{row\}/g, rowKey);
          if (!fieldsByName.has(fieldName)) continue;
          bind(
            addr,
            {
              field: fieldName,
              format: grid.format,
              precision: grid.precision,
              isTime: grid.isTime,
            },
            'map',
          );
        }
      }
    }
  }

  // Layer 2: field.cell on formDef.fields
  for (const f of fields) {
    if (typeof f.cell === 'string' && f.cell.trim()) {
      bind(f.cell, { field: f.name }, 'field.cell');
    }
  }

  // Layer 3: workbook definedNames matching field names
  for (const dn of workbook.definedNames || []) {
    if (dn.localSheetId !== null && dn.localSheetId !== targetSheetIndex) continue;
    const matched = fieldsByLowerName.get(dn.name.toLowerCase());
    if (!matched) continue;
    const cleanedRef = dn.formula.replace(/^=/, '').trim();
    const parsed = parseCellRef(cleanedRef);
    if (!parsed) continue;
    if (parsed.sheet && parsed.sheet !== targetSheet.name) continue;
    bind(parsed.address, { field: matched.name }, 'definedName');
  }

  // Layer 4: optional autoMap heuristic
  if (autoMap) {
    const autoMatches = autoMapSheet(targetSheet, formDef, cellToField, claimedFields);
    for (const [addr, entry] of autoMatches) {
      bind(addr, entry, 'auto');
    }
  }

  const fieldToCell = new Map();
  for (const [addr, entry] of cellToField) {
    if (!fieldToCell.has(entry.field)) fieldToCell.set(entry.field, addr);
  }

  return { targetSheet, targetSheetIndex, cellToField, fieldToCell, unknownFieldTargets };
}

// ---------------------------------------------------------------------------
// Pattern recognition & Excel-to-R4F formula translation
// ---------------------------------------------------------------------------

function sameNode(a, b) {
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'ref') return a.ref.address === b.ref.address && (a.ref.sheet || null) === (b.ref.sheet || null);
  if (a.type === 'number' || a.type === 'string' || a.type === 'bool' || a.type === 'error') return a.value === b.value;
  if (a.type === 'ident') return a.name === b.name;
  if (a.type === 'unary' || a.type === 'percent') return a.op === b.op && sameNode(a.arg, b.arg);
  if (a.type === 'binary' || a.type === 'cmp') return a.op === b.op && sameNode(a.left, b.left) && sameNode(a.right, b.right);
  if (a.type === 'range') return sameNode(a.start, b.start) && sameNode(a.end, b.end);
  if (a.type === 'call') {
    return a.name === b.name && a.args.length === b.args.length && a.args.every((arg, idx) => sameNode(arg, b.args[idx]));
  }
  return false;
}

const isEmptyStr = (n) => n?.type === 'string' && n.value === '';
const isNum = (n, val) => n?.type === 'number' && n.value === val;

function isBlankCheck(cond, targetExpr) {
  if (!cond) return false;
  if (cond.type === 'cmp' && cond.op === '=') {
    if (isEmptyStr(cond.left) || isEmptyStr(cond.right)) return true;
    if (isNum(cond.right, 0) && sameNode(cond.left, targetExpr)) return true;
    if (isNum(cond.left, 0) && sameNode(cond.right, targetExpr)) return true;
    if (cond.left.type === 'call' && (cond.left.name === 'LEN' || cond.left.name === 'COUNT' || cond.left.name === 'COUNTA') && isNum(cond.right, 0)) return true;
  }
  if (cond.type === 'cmp' && cond.op === '<' && cond.left.type === 'call' && cond.left.name === 'COUNT') {
    return true;
  }
  if (cond.type === 'call' && cond.name === 'ISBLANK') return true;
  if (cond.type === 'call' && cond.name === 'OR' && cond.args.length > 0) {
    return cond.args.every((a) => isBlankCheck(a, targetExpr));
  }
  return false;
}

function isNonBlankCheck(cond) {
  if (!cond) return false;
  if (cond.type === 'cmp' && cond.op === '<>' && (isEmptyStr(cond.left) || isEmptyStr(cond.right))) {
    return true;
  }
  if (cond.type === 'call' && cond.name === 'NOT' && cond.args.length === 1) {
    return isBlankCheck(cond.args[0], null);
  }
  if (cond.type === 'call' && cond.name === 'AND' && cond.args.length > 0) {
    return cond.args.every((a) => isNonBlankCheck(a));
  }
  if (cond.type === 'cmp' && (cond.op === '>=' || cond.op === '=') && cond.left.type === 'call' && cond.left.name === 'COUNT') {
    return true;
  }
  if (cond.type === 'cmp' && cond.op === '>' && cond.left.type === 'call' && cond.left.name === 'COUNTA' && isNum(cond.right, 0)) {
    return true;
  }
  return false;
}

/**
 * Match `end - start + 1` or `1 + end - start` or `end + 1 - start` and return `{ end, start }`.
 */
function matchWrappedDiff(node) {
  // Flatten additive terms with signs: +term or -term
  const terms = [];
  function collect(n, sign) {
    if (n.type === 'binary' && n.op === '+') {
      collect(n.left, sign);
      collect(n.right, sign);
    } else if (n.type === 'binary' && n.op === '-') {
      collect(n.left, sign);
      collect(n.right, -sign);
    } else {
      terms.push({ sign, node: n });
    }
  }
  collect(node, 1);
  if (terms.length !== 3) return null;
  const oneTerm = terms.find((t) => t.sign === 1 && isNum(t.node, 1));
  const posRef = terms.find((t) => t.sign === 1 && t.node.type === 'ref');
  const negRef = terms.find((t) => t.sign === -1 && t.node.type === 'ref');
  if (!oneTerm || !posRef || !negRef) return null;
  return { end: posRef.node, start: negRef.node };
}

function matchPlainSub(node) {
  if (node?.type === 'binary' && node.op === '-' && node.left.type === 'ref' && node.right.type === 'ref') {
    return { end: node.left, start: node.right };
  }
  return null;
}

function matchCompareLt(cond) {
  if (cond?.type !== 'cmp') return null;
  if (cond.op === '<' && cond.left.type === 'ref' && cond.right.type === 'ref') {
    return { end: cond.left, start: cond.right, swapped: false };
  }
  if (cond.op === '>' && cond.left.type === 'ref' && cond.right.type === 'ref') {
    return { end: cond.right, start: cond.left, swapped: false };
  }
  if (cond.op === '>=' && cond.left.type === 'ref' && cond.right.type === 'ref') {
    return { end: cond.left, start: cond.right, swapped: true };
  }
  if (cond.op === '<=' && cond.left.type === 'ref' && cond.right.type === 'ref') {
    return { end: cond.right, start: cond.left, swapped: true };
  }
  return null;
}

function isTimeRef(refNode, ctx) {
  if (refNode?.type !== 'ref') return false;
  const addr = refNode.ref.address;
  const mapping = ctx.cellToField.get(addr);
  if (mapping?.isTime) return true;
  const cell = ctx.targetSheet.cells.get(addr);
  return cell?.numberFormat?.kind === 'time';
}

function matchTimeDiffPattern(node, ctx) {
  // 1. MOD(end - start, 1)
  if (node.type === 'call' && node.name === 'MOD' && node.args.length === 2 && isNum(node.args[1], 1)) {
    const sub = matchPlainSub(node.args[0]);
    if (sub) return sub;
  }

  // 2. IF(end < start, end + 1 - start, end - start) or IF(end >= start, end - start, end + 1 - start)
  if (node.type === 'call' && node.name === 'IF' && node.args.length === 3) {
    const cmp = matchCompareLt(node.args[0]);
    if (cmp) {
      const wrappedNode = cmp.swapped ? node.args[2] : node.args[1];
      const plainNode = cmp.swapped ? node.args[1] : node.args[2];
      const w = matchWrappedDiff(wrappedNode);
      const p = matchPlainSub(plainNode);
      if (w && p && sameNode(w.end, cmp.end) && sameNode(w.start, cmp.start) && sameNode(p.end, cmp.end) && sameNode(p.start, cmp.start)) {
        return { end: cmp.end, start: cmp.start };
      }
    }
  }

  // 3. (end - start) + (end < start) or (end - start) + IF(end < start, 1, 0)
  if (node.type === 'binary' && node.op === '+') {
    const pairs = [
      [node.left, node.right],
      [node.right, node.left],
    ];
    for (const [subSide, rollSide] of pairs) {
      const p = matchPlainSub(subSide);
      if (!p) continue;
      const cmp = matchCompareLt(rollSide);
      if (cmp && !cmp.swapped && sameNode(cmp.end, p.end) && sameNode(cmp.start, p.start)) {
        return p;
      }
      if (rollSide.type === 'call' && rollSide.name === 'IF' && rollSide.args.length === 3) {
        const ifCmp = matchCompareLt(rollSide.args[0]);
        if (
          ifCmp &&
          !ifCmp.swapped &&
          sameNode(ifCmp.end, p.end) &&
          sameNode(ifCmp.start, p.start) &&
          isNum(rollSide.args[1], 1) &&
          isNum(rollSide.args[2], 0)
        ) {
          return p;
        }
      }
    }
  }

  // 4. Plain subtraction of two time-formatted cells
  const plain = matchPlainSub(node);
  if (plain && isTimeRef(plain.end, ctx) && isTimeRef(plain.start, ctx)) {
    return plain;
  }

  return null;
}

function compactFieldList(fields, allFormFields, isCommutative) {
  if (fields.length <= 1) return fields;
  const legMatches = fields.map((name) => /^leg(\d+)_([a-z0-9_]+)$/.exec(name));
  if (legMatches.every(Boolean)) {
    const suffix = legMatches[0][2];
    if (legMatches.every((m) => m[2] === suffix)) {
      const wildPattern = `leg*_${suffix}`;
      const wildExpanded = expandFieldPattern(wildPattern, allFormFields);
      const sameExact = wildExpanded.length === fields.length && wildExpanded.every((f, i) => f === fields[i]);
      const sameSet =
        isCommutative &&
        wildExpanded.length === fields.length &&
        new Set(wildExpanded).size === fields.length &&
        fields.every((f) => wildExpanded.includes(f));
      if (sameExact || sameSet) return [wildPattern];

      const nums = legMatches.map((m) => Number(m[1]));
      const rangePattern = `leg${nums[0]}_${suffix}..leg${nums[nums.length - 1]}_${suffix}`;
      const rangeExpanded = expandFieldPattern(rangePattern, allFormFields);
      if (rangeExpanded.length === fields.length && rangeExpanded.every((f, i) => f === fields[i])) {
        return [rangePattern];
      }
    }
  }
  return fields;
}

/**
 * Translate a single Excel formula string into Ready 4 Forms formula syntax and format metadata.
 */
export function translateExcelFormula(excelFormula, ctx) {
  const warnings = [];
  const missingCells = [];

  let ast;
  try {
    ast = parseExcelFormula(excelFormula);
  } catch (err) {
    return { ok: false, reason: 'parse_error', detail: err.message, missingCells, warnings };
  }

  function expandDefinedNames(node, visiting = new Set()) {
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'ident') {
      const dn = ctx.definedNamesMap?.get(node.name.toLowerCase());
      if (!dn) return node;
      if (visiting.has(dn.name.toLowerCase())) {
        throw new Error(`Circular defined name "${dn.name}"`);
      }
      const nextVisiting = new Set(visiting);
      nextVisiting.add(dn.name.toLowerCase());
      const parsed = parseExcelFormula(dn.formula);
      return expandDefinedNames(parsed, nextVisiting);
    }
    if (node.type === 'unary' || node.type === 'percent') {
      return { ...node, arg: expandDefinedNames(node.arg, visiting) };
    }
    if (node.type === 'binary' || node.type === 'cmp') {
      return {
        ...node,
        left: expandDefinedNames(node.left, visiting),
        right: expandDefinedNames(node.right, visiting),
      };
    }
    if (node.type === 'range') {
      return {
        ...node,
        start: expandDefinedNames(node.start, visiting),
        end: expandDefinedNames(node.end, visiting),
      };
    }
    if (node.type === 'call') {
      return { ...node, args: node.args.map((a) => expandDefinedNames(a, visiting)) };
    }
    return node;
  }

  function unwrapGuards(node) {
    if (!node) return node;
    if (node.type === 'call' && (node.name === 'IFERROR' || node.name === 'IFNA') && node.args.length === 2) {
      const fallback = node.args[1];
      if (isEmptyStr(fallback)) return unwrapGuards(node.args[0]);
      if (isNum(fallback, 0)) {
        warnings.push(`${node.name}(..., 0) simplified; blank inputs stay blank`);
        return unwrapGuards(node.args[0]);
      }
      return node;
    }
    if (node.type === 'call' && node.name === 'IF' && node.args.length === 3) {
      const [cond, thenNode, elseNode] = node.args;
      if (isEmptyStr(thenNode) && isBlankCheck(cond, elseNode)) {
        return unwrapGuards(elseNode);
      }
      if (isEmptyStr(elseNode) && isNonBlankCheck(cond)) {
        return unwrapGuards(thenNode);
      }
    }
    return node;
  }

  function resolveRefToField(refNode) {
    if (refNode.ref.sheet && refNode.ref.sheet !== ctx.targetSheet.name) {
      throw Object.assign(new Error(`Cross-sheet reference "${refNode.raw}" is not supported`), {
        code: 'cross_sheet_reference',
        cell: refNode.raw,
      });
    }
    const mapped = ctx.cellToField.get(refNode.ref.address);
    if (!mapped) {
      missingCells.push(refNode.ref.address);
      throw Object.assign(new Error(`Referenced cell ${refNode.ref.address} is not mapped to a form field`), {
        code: 'unmapped_reference',
        cell: refNode.ref.address,
      });
    }
    return mapped.field;
  }

  function resolveRangeToArgs(rangeNode, isCommutative) {
    if (rangeNode.start.type !== 'ref' || rangeNode.end.type !== 'ref') {
      throw Object.assign(new Error('Range endpoints must be cell references'), { code: 'invalid_range' });
    }
    for (const ep of [rangeNode.start, rangeNode.end]) {
      if (ep.ref.sheet && ep.ref.sheet !== ctx.targetSheet.name) {
        throw Object.assign(new Error(`Cross-sheet range "${ep.raw}" is not supported`), {
          code: 'cross_sheet_reference',
          cell: ep.raw,
        });
      }
    }
    const coords = expandCellRange(rangeNode.start.ref, rangeNode.end.ref);
    const mappedFields = [];
    for (const c of coords) {
      const mapped = ctx.cellToField.get(c.address);
      if (mapped) {
        mappedFields.push(mapped.field);
      } else {
        const cell = ctx.targetSheet.cells.get(c.address);
        if (cell && (cell.formula || (cell.value !== null && String(cell.value).trim() !== ''))) {
          warnings.push(`Unmapped non-empty cell ${c.address} skipped in range ${rangeNode.start.ref.address}:${rangeNode.end.ref.address}`);
        } else {
          warnings.push(`Skipped blank unmapped cell ${c.address} in range ${rangeNode.start.ref.address}:${rangeNode.end.ref.address}`);
        }
      }
    }
    if (!mappedFields.length) {
      for (const c of coords) missingCells.push(c.address);
      throw Object.assign(
        new Error(`Range ${rangeNode.start.ref.address}:${rangeNode.end.ref.address} has no mapped fields`),
        { code: 'unmapped_reference' },
      );
    }
    return compactFieldList(mappedFields, ctx.formDef?.fields || [], isCommutative);
  }

  function isTimeScaledCall(node) {
    const td = matchTimeDiffPattern(node, ctx);
    if (td) return true;
    if (node.type === 'call' && (node.name === 'SUM' || node.name === 'AVERAGE' || node.name === 'AVG')) {
      // Check if all referenced cells in args are time-formatted
      const refs = [];
      for (const a of node.args) {
        if (a.type === 'ref') refs.push(a);
        else if (a.type === 'range' && a.start.type === 'ref' && a.end.type === 'ref') {
          const coords = expandCellRange(a.start.ref, a.end.ref);
          for (const c of coords) {
            if (ctx.cellToField.has(c.address)) refs.push({ type: 'ref', ref: { address: c.address } });
          }
        }
      }
      return refs.length > 0 && refs.every((r) => isTimeRef(r, ctx));
    }
    return false;
  }

  function matchDayToHourScale(node) {
    if (node.type !== 'binary' || node.op !== '*') return null;
    if (isNum(node.right, 24) && isTimeScaledCall(unwrapGuards(node.left))) return unwrapGuards(node.left);
    if (isNum(node.left, 24) && isTimeScaledCall(unwrapGuards(node.right))) return unwrapGuards(node.right);
    return null;
  }

  let formatHint = null;
  let precisionHint = undefined;

  function emit(rawNode, parentPrec = 0) {
    const node = unwrapGuards(rawNode);

    // Check TIME_DIFF first (handles IF-based midnight rollover before rejecting IF)
    const td = matchTimeDiffPattern(node, ctx);
    if (td) {
      if (!formatHint) formatHint = 'hh:mm';
      return `TIME_DIFF(${resolveRefToField(td.end)}, ${resolveRefToField(td.start)})`;
    }

    // Check MROUND(timeExpr * 24, 0.1) -> TENTHS
    if (node.type === 'call' && node.name === 'MROUND' && node.args.length === 2 && isNum(node.args[1], 0.1)) {
      const scaled = matchDayToHourScale(unwrapGuards(node.args[0]));
      if (scaled && matchTimeDiffPattern(scaled, ctx)) {
        const inner = emit(scaled, 0);
        formatHint = 'TENTHS';
        precisionHint = undefined;
        return inner;
      }
    }

    // Check ROUND(timeExpr * 24, d)
    if (node.type === 'call' && node.name === 'ROUND' && node.args.length === 2 && node.args[1].type === 'number') {
      const digits = node.args[1].value;
      const scaled = matchDayToHourScale(unwrapGuards(node.args[0]));
      if (scaled) {
        const inner = emit(scaled, 0);
        if (digits === 1 && matchTimeDiffPattern(scaled, ctx)) {
          formatHint = 'TENTHS';
          precisionHint = undefined;
          return inner;
        }
        if (Number.isInteger(digits) && digits >= 0 && digits <= 6) {
          formatHint = 'decimal';
          precisionHint = digits;
          return `ROUND(${inner}, ${digits})`;
        }
      }
    }

    // Check bare timeExpr * 24
    const scaled = matchDayToHourScale(node);
    if (scaled) {
      const inner = emit(scaled, 0);
      formatHint = 'decimal';
      return inner;
    }

    if (node.type === 'number') return String(node.value);
    if (node.type === 'ref') return resolveRefToField(node);
    if (node.type === 'ident') {
      throw Object.assign(new Error(`Unknown Excel name "${node.name}"`), { code: 'unknown_name' });
    }
    if (node.type === 'string' || node.type === 'bool' || node.type === 'error') {
      throw Object.assign(new Error(`Unsupported literal in formula (${node.type})`), { code: 'unsupported_literal' });
    }
    if (node.type === 'percent') {
      if (node.arg.type === 'number') return String(cleanNum(node.arg.value / 100));
      const expr = `(${emit(node.arg, 2)} / 100)`;
      return parentPrec > 2 ? expr : `${emit(node.arg, 2)} / 100`;
    }
    if (node.type === 'unary') {
      if (node.op === '+') return emit(node.arg, parentPrec);
      const inner = emit(node.arg, 3);
      return parentPrec > 3 ? `(-${inner})` : `-${inner}`;
    }
    if (node.type === 'binary') {
      if (node.op === '^' || node.op === '&') {
        throw Object.assign(new Error(`Unsupported Excel operator "${node.op}"`), { code: 'unsupported_operator' });
      }
      const prec = node.op === '*' || node.op === '/' ? 2 : 1;
      const left = emit(node.left, prec);
      const rightNeedsParens = node.op === '-' || node.op === '/' ? prec + 1 : prec;
      const right = emit(node.right, rightNeedsParens);
      const expr = `${left} ${node.op} ${right}`;
      return parentPrec > prec ? `(${expr})` : expr;
    }
    if (node.type === 'cmp') {
      throw Object.assign(new Error(`Unsupported comparison operator "${node.op}"`), { code: 'unsupported_operator' });
    }
    if (node.type === 'range') {
      throw Object.assign(new Error('Cell range is only allowed inside aggregate functions (SUM, AVG, MIN, MAX)'), {
        code: 'unsupported_range',
      });
    }
    if (node.type === 'call') {
      const agg = SUPPORTED_AGGREGATES.get(node.name);
      if (agg) {
        if (!node.args.length) {
          throw Object.assign(new Error(`${node.name}() requires at least 1 argument`), { code: 'invalid_arity' });
        }
        const outArgs = [];
        for (const a of node.args) {
          const ua = unwrapGuards(a);
          if (ua.type === 'range') {
            outArgs.push(...resolveRangeToArgs(ua, true));
          } else {
            outArgs.push(emit(ua, 0));
          }
        }
        return `${agg}(${outArgs.join(', ')})`;
      }
      if (node.name === 'ROUND') {
        if (node.args.length < 1 || node.args.length > 2) {
          throw Object.assign(new Error('ROUND() expects 1 or 2 arguments'), { code: 'invalid_arity' });
        }
        const valExpr = emit(node.args[0], 0);
        if (node.args.length === 1) return `ROUND(${valExpr})`;
        if (node.args[1].type !== 'number' || !Number.isInteger(node.args[1].value) || node.args[1].value < 0 || node.args[1].value > 6) {
          throw Object.assign(new Error('ROUND() digits must be an integer between 0 and 6'), {
            code: 'unsupported_function',
          });
        }
        if (!formatHint) {
          formatHint = 'decimal';
          precisionHint = node.args[1].value;
        }
        return `ROUND(${valExpr}, ${node.args[1].value})`;
      }
      throw Object.assign(new Error(`Unsupported Excel function "${node.name}()"`), { code: 'unsupported_function' });
    }
    throw new Error(`Unsupported AST node "${node.type}"`);
  }

  let expanded;
  try {
    expanded = expandDefinedNames(ast);
  } catch (err) {
    return { ok: false, reason: 'defined_name_error', detail: err.message, missingCells, warnings };
  }

  let formula;
  try {
    formula = emit(expanded, 0);
  } catch (err) {
    return {
      ok: false,
      reason: err.code || 'translation_error',
      detail: err.message,
      missingCells,
      warnings,
    };
  }

  // Format & precision resolution priority:
  // explicit mapping override > formula pattern hint > cell style > existing field > default decimal
  const meta = ctx.targetCellMeta || {};
  const styleFmt = ctx.targetCell?.numberFormat;
  const existing = ctx.targetField || {};

  let format = meta.format || formatHint || styleFmt?.format || existing.format || 'decimal';
  let precision;
  if (format === 'decimal') {
    if (meta.precision !== undefined) precision = meta.precision;
    else if (precisionHint !== undefined) precision = precisionHint;
    else if (styleFmt?.kind === 'number' && styleFmt.precision !== undefined) precision = styleFmt.precision;
    else if (existing.precision !== undefined) precision = existing.precision;
  }

  return { ok: true, formula, format, precision, warnings };
}

// ---------------------------------------------------------------------------
// Public inspection, starter-mapping, import, and formatting helpers
// ---------------------------------------------------------------------------

/** Inspect an `.xlsx` buffer and summarize sheets, formulas, and defined names. */
export function inspectWorkbook(buffer, { sheet } = {}) {
  const wb = readXlsx(buffer);
  const selected = sheet ? [selectSheet(wb, sheet).sheet] : wb.sheets;
  return {
    sheets: selected.map((s) => {
      const formulas = [];
      for (const cell of s.cells.values()) {
        if (cell.formula) {
          formulas.push({
            cell: cell.address,
            formula: cell.formula,
            value: cell.value,
            numberFormat: cell.numberFormat,
          });
        }
      }
      return {
        name: s.name,
        sheetId: s.sheetId,
        cellCount: s.cells.size,
        formulaCount: formulas.length,
        maxRow: s.maxRow,
        maxCol: s.maxCol,
        formulas,
      };
    }),
    definedNames: wb.definedNames,
  };
}

/** Generate a starter mapping JSON object for a workbook + form definition. */
export function buildStarterMapping({ workbookBuffer, workbook, formDef, sheet, autoMap = true }) {
  const wb = workbook || readXlsx(workbookBuffer);
  const { targetSheet, cellToField } = resolveCellMapping({ workbook: wb, sheet, formDef, autoMap });
  const cells = {};
  for (const [addr, info] of cellToField) {
    cells[addr] = info.field;
  }
  const unmappedFormulas = [];
  for (const cell of targetSheet.cells.values()) {
    if (cell.formula && !cellToField.has(cell.address)) {
      unmappedFormulas.push({ cell: cell.address, formula: cell.formula });
    }
  }
  return {
    sheet: targetSheet.name,
    cells,
    unmappedFormulas,
  };
}

/** Format a form.json object with one field per line for clean diffs. */
export function formatFormJson(def) {
  const { fields = [], ...head } = def;
  const headJson = JSON.stringify(head, null, 2).replace(/\n}$/, '');
  const fieldsJson = fields.map((f) => `    ${JSON.stringify(f)}`).join(',\n');
  return `${headJson},\n  "fields": [\n${fieldsJson}\n  ]\n}\n`;
}

/**
 * Import Excel formulas from a workbook into a cloned `formDef` and validate the result.
 */
export function importExcelFormulas({
  workbookBuffer,
  workbook,
  formDef,
  sheet,
  mapping = null,
  autoMap = false,
  overwrite = false,
  recordCells = false,
}) {
  if (!formDef || typeof formDef !== 'object') {
    throw new Error('formDef object is required');
  }
  const wb = workbook || readXlsx(workbookBuffer);
  const updatedDef = structuredClone(formDef);
  const { targetSheet, cellToField, fieldToCell, unknownFieldTargets } = resolveCellMapping({
    workbook: wb,
    sheet,
    formDef: updatedDef,
    mapping,
    autoMap,
  });

  if (unknownFieldTargets.length) {
    throw new Error(
      `Mapping references unknown form field(s): ${unknownFieldTargets.map((u) => `${u.cell}->${u.field}`).join(', ')}`,
    );
  }

  const definedNamesMap = new Map();
  for (const dn of wb.definedNames || []) {
    if (dn.localSheetId === null || wb.sheets[dn.localSheetId]?.name === targetSheet.name) {
      definedNamesMap.set(dn.name.toLowerCase(), dn);
    }
  }

  const fieldsByName = new Map((updatedDef.fields || []).map((f) => [f.name, f]));
  const applied = [];
  const skipped = [];
  const unmappedFormulas = [];
  const warnings = [];

  for (const cell of targetSheet.cells.values()) {
    if (!cell.formula) continue;
    const mapped = cellToField.get(cell.address);
    if (!mapped) {
      unmappedFormulas.push({ cell: cell.address, formula: cell.formula });
      continue;
    }

    const field = fieldsByName.get(mapped.field);
    if (INCOMPATIBLE_WIDGETS.has(field.widget)) {
      skipped.push({
        cell: cell.address,
        field: field.name,
        reason: 'incompatible_widget',
        detail: `widget "${field.widget}" cannot be calculated`,
      });
      continue;
    }

    if (field.type === 'calculated' && typeof field.formula === 'string' && field.formula.trim() && !overwrite) {
      skipped.push({
        cell: cell.address,
        field: field.name,
        reason: 'existing_formula',
        detail: 'field already has a formula (pass overwrite to replace)',
      });
      continue;
    }

    const tx = translateExcelFormula(cell.formula, {
      targetSheet,
      workbook: wb,
      cellToField,
      formDef: updatedDef,
      definedNamesMap,
      targetCell: cell,
      targetCellMeta: mapped,
      targetField: field,
    });

    for (const w of tx.warnings) warnings.push(`${cell.address} (${field.name}): ${w}`);

    if (!tx.ok) {
      skipped.push({
        cell: cell.address,
        field: field.name,
        reason: tx.reason,
        detail: tx.detail,
        missingCells: tx.missingCells,
      });
      continue;
    }

    field.type = 'calculated';
    field.formula = tx.formula;
    field.format = tx.format;
    if (tx.format === 'decimal' && tx.precision !== undefined) {
      field.precision = tx.precision;
    } else {
      delete field.precision;
    }

    applied.push({
      cell: cell.address,
      field: field.name,
      excelFormula: cell.formula,
      formula: tx.formula,
      format: tx.format,
      ...(field.precision !== undefined ? { precision: field.precision } : {}),
      source: mapped.source,
    });
  }

  if (recordCells) {
    for (const [fieldName, addr] of fieldToCell) {
      const f = fieldsByName.get(fieldName);
      if (f) f.cell = addr;
    }
  }

  let valid = true;
  let validationErrors = [];
  try {
    validateFormDefinition(updatedDef);
  } catch (err) {
    valid = false;
    validationErrors = err.errors || [err.message];
  }

  return {
    sheet: targetSheet.name,
    formDef: updatedDef,
    applied,
    skipped,
    unmappedFormulas,
    warnings,
    mappedCount: cellToField.size,
    valid,
    validationErrors,
  };
}
