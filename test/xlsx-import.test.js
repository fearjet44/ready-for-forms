import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { evaluateFormFormulas } from '../public/formulas.js';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';
import {
  buildStarterMapping,
  importExcelFormulas,
  inspectWorkbook,
  parseExcelFormula,
  translateExcelFormula,
} from '../src/forms/xlsx-import.js';
import {
  classifyNumberFormat,
  colLettersToIndex,
  indexToColLetters,
  parseCellRef,
  readXlsx,
  readZipEntries,
  shiftExcelFormula,
} from '../src/forms/xlsx-reader.js';
import { createZipWriter } from '../src/zip.js';
import { form1Values } from './fixtures/values.js';

const FORMS_DIR = new URL('../forms/', import.meta.url).pathname;
const CLI_PATH = new URL('../scripts/import-formulas.mjs', import.meta.url).pathname;

function xmlEsc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Build a minimal valid .xlsx ZIP buffer from sheets, sharedStrings, styles, and definedNames.
 */
function buildSyntheticXlsx({
  sheets = [],
  sharedStrings = [],
  customNumFmts = [],
  cellXfs = [{ numFmtId: 0 }],
  definedNames = [],
  relsPrefix = '',
  dataDescriptorZip = false,
} = {}) {
  const files = new Map();

  const wbSheetsXml = sheets
    .map(
      (s, idx) =>
        `<sheet name="${xmlEsc(s.name)}" sheetId="${idx + 1}" r:id="rId${idx + 1}"/>`,
    )
    .join('');

  const definedNamesXml = definedNames.length
    ? `<definedNames>${definedNames
        .map(
          (dn) =>
            `<definedName name="${xmlEsc(dn.name)}"${
              dn.localSheetId !== undefined && dn.localSheetId !== null
                ? ` localSheetId="${dn.localSheetId}"`
                : ''
            }>${xmlEsc(dn.formula)}</definedName>`,
        )
        .join('')}</definedNames>`
    : '';

  files.set(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
      `<sheets>${wbSheetsXml}</sheets>${definedNamesXml}</workbook>`,
  );

  const relsXml = sheets
    .map(
      (_s, idx) =>
        `<Relationship Id="rId${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${relsPrefix}worksheets/sheet${idx + 1}.xml"/>`,
    )
    .join('');
  files.set(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsXml}</Relationships>`,
  );

  if (sharedStrings.length) {
    const sis = sharedStrings
      .map((item) => (item.rawXml ? `<si>${item.rawXml}</si>` : `<si><t>${xmlEsc(item)}</t></si>`))
      .join('');
    files.set(
      'xl/sharedStrings.xml',
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${sis}</sst>`,
    );
  }

  const numFmtsXml = customNumFmts.length
    ? `<numFmts count="${customNumFmts.length}">${customNumFmts
        .map((nf) => `<numFmt numFmtId="${nf.id}" formatCode="${xmlEsc(nf.code)}"/>`)
        .join('')}</numFmts>`
    : '';
  const xfsXml = `<cellXfs count="${cellXfs.length}">${cellXfs
    .map((xf) => `<xf numFmtId="${xf.numFmtId}"/>`)
    .join('')}</cellXfs>`;
  files.set(
    'xl/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${numFmtsXml}${xfsXml}</styleSheet>`,
  );

  sheets.forEach((s, idx) => {
    const rowsByNum = new Map();
    for (const cell of s.cells || []) {
      const parsed = parseCellRef(cell.r);
      const rNum = cell.row || parsed?.row;
      if (!rowsByNum.has(rNum)) rowsByNum.set(rNum, []);
      rowsByNum.get(rNum).push(cell);
    }
    const sortedRows = [...rowsByNum.entries()].sort((a, b) => a[0] - b[0]);
    const rowsXml = sortedRows
      .map(([rNum, rowCells]) => {
        const cellsXml = rowCells
          .map((c) => {
            const attrs = [];
            if (!c.omitRef && c.r) attrs.push(`r="${c.r}"`);
            if (c.s !== undefined) attrs.push(`s="${c.s}"`);
            if (c.t) attrs.push(`t="${c.t}"`);
            const attrStr = attrs.length ? ` ${attrs.join(' ')}` : '';

            let inner = '';
            if (c.f !== undefined) {
              if (typeof c.f === 'string') {
                inner += `<f>${xmlEsc(c.f)}</f>`;
              } else {
                const fAttrs = [];
                if (c.f.t) fAttrs.push(`t="${c.f.t}"`);
                if (c.f.si !== undefined) fAttrs.push(`si="${c.f.si}"`);
                if (c.f.ref) fAttrs.push(`ref="${c.f.ref}"`);
                const fa = fAttrs.length ? ` ${fAttrs.join(' ')}` : '';
                inner += c.f.text !== undefined ? `<f${fa}>${xmlEsc(c.f.text)}</f>` : `<f${fa}/>`;
              }
            }
            if (c.is !== undefined) {
              inner += `<is><t>${xmlEsc(c.is)}</t></is>`;
            }
            if (c.v !== undefined) {
              inner += `<v>${xmlEsc(c.v)}</v>`;
            }
            return `<c${attrStr}>${inner}</c>`;
          })
          .join('');
        return `<row r="${rNum}">${cellsXml}</row>`;
      })
      .join('');

    files.set(
      `xl/worksheets/sheet${idx + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`,
    );
  });

  if (!dataDescriptorZip) {
    const zip = createZipWriter();
    const parts = [];
    for (const [name, content] of files) {
      parts.push(zip.file(name, Buffer.from(content, 'utf8')));
    }
    parts.push(zip.end());
    return Buffer.concat(parts);
  }

  // Build a ZIP with bit 3 (0x0008) data descriptors and zeroed local header sizes
  const parts = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const raw = Buffer.from(content, 'utf8');
    const body = deflateRawSync(raw);
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6); // UTF-8 + data descriptor bit 3
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(nameBytes.length, 26);

    const desc = Buffer.alloc(16);
    desc.writeUInt32LE(0x08074b50, 0);
    desc.writeUInt32LE(crc, 4);
    desc.writeUInt32LE(body.length, 8);
    desc.writeUInt32LE(raw.length, 12);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0808, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt32LE(offset, 42);

    const chunk = Buffer.concat([local, nameBytes, body, desc]);
    parts.push(chunk);
    central.push(Buffer.concat([cd, nameBytes]));
    offset += chunk.length;
  }
  const dir = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(central.length, 8);
  eocd.writeUInt16LE(central.length, 10);
  eocd.writeUInt32LE(dir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  parts.push(dir, eocd);
  return Buffer.concat(parts);
}

describe('xlsx-reader: ZIP, XML, styles, shared strings, and shared formulas', () => {
  it('parses coordinates and shifts shared formulas with $ anchors and string literals intact', () => {
    assert.equal(colLettersToIndex('A'), 1);
    assert.equal(colLettersToIndex('AA'), 27);
    assert.equal(indexToColLetters(27), 'AA');
    assert.deepEqual(parseCellRef("'Form 1'!$C$15"), {
      sheet: 'Form 1',
      col: 3,
      row: 15,
      colAbs: true,
      rowAbs: true,
      address: 'C15',
    });

    assert.equal(
      shiftExcelFormula('IF($A1="C1", MOD(C16-C17, 1)*24, SUM(C$5:C5))', 2, 1),
      'IF($A2="C1", MOD(E17-E18, 1)*24, SUM(E$5:E6))',
    );
    assert.equal(shiftExcelFormula('Sheet1!B2 + 1', 1, 1), 'Sheet1!C3 + 1');
  });

  it('reads data-descriptor ZIPs, /xl/-prefixed rels, rich text shared strings, inline strings, styles, and shared formulas', () => {
    const buf = buildSyntheticXlsx({
      dataDescriptorZip: true,
      relsPrefix: '/xl/',
      sharedStrings: [
        'Plain & Simple',
        { rawXml: '<r><t xml:space="preserve">Rich </t></r><r><t>Text</t></r><rPh sb="0" eb="1"><t>IGN</t></rPh>' },
      ],
      customNumFmts: [{ id: 164, code: '[h]:mm' }, { id: 165, code: '#,##0.0' }],
      cellXfs: [{ numFmtId: 0 }, { numFmtId: 20 }, { numFmtId: 164 }, { numFmtId: 165 }],
      definedNames: [
        { name: 'airframe_to_date', formula: 'Sheet1!$B$2' },
        { name: '_xlnm.Print_Area', formula: 'Sheet1!$A$1:$D$10' },
      ],
      sheets: [
        {
          name: 'Sheet1',
          cells: [
            { r: 'A1', t: 's', v: '0' },
            { r: 'A2', t: 's', v: '1' },
            { r: 'A3', t: 'inlineStr', is: 'Inline <Tag>' },
            { r: 'B2', s: 3, v: '100.5' },
            { r: 'C1', s: 1, v: '0.5' },
            { r: 'C2', s: 2, f: { t: 'shared', si: '0', ref: 'C2:D2', text: '=C1+1' } },
            { r: 'D2', s: 2, f: { t: 'shared', si: '0' } },
          ],
        },
      ],
    });

    const wb = readXlsx(buf);
    assert.equal(wb.sheets.length, 1);
    const s = wb.sheets[0];
    assert.equal(s.cells.get('A1').value, 'Plain & Simple');
    assert.equal(s.cells.get('A2').value, 'Rich Text');
    assert.equal(s.cells.get('A3').value, 'Inline <Tag>');
    assert.equal(s.cells.get('B2').numberFormat.precision, 1);
    assert.equal(s.cells.get('C1').numberFormat.kind, 'time');
    assert.equal(s.cells.get('C2').formula, 'C1+1');
    assert.equal(s.cells.get('D2').formula, 'D1+1');
    assert.equal(wb.definedNames.length, 1);
    assert.equal(wb.definedNames[0].name, 'airframe_to_date');
  });

  it('rejects OLE2 .xls files, XXE DOCTYPEs, path traversal, and oversize ZIP limits', () => {
    const ole2 = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
    assert.throws(() => readZipEntries(ole2), /Legacy binary \.xls/);

    const xxeZip = createZipWriter();
    const xxeBuf = Buffer.concat([
      xxeZip.file('xl/workbook.xml', '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>'),
      xxeZip.end(),
    ]);
    assert.throws(() => readXlsx(xxeBuf), /DOCTYPE/);

    const travZip = createZipWriter();
    const travBuf = Buffer.concat([travZip.file('../evil.xml', 'x'), travZip.end()]);
    assert.throws(() => readZipEntries(travBuf), /Unsafe ZIP entry path/);

    const normalBuf = buildSyntheticXlsx({ sheets: [{ name: 'S', cells: [{ r: 'A1', v: '1' }] }] });
    assert.throws(() => readZipEntries(normalBuf, { maxEntries: 1 }), /entry limit/);
    assert.throws(() => readZipEntries(normalBuf, { maxTotalBytes: 10 }), /uncompressed size/);
  });

  it('classifies Excel number formats accurately', () => {
    assert.deepEqual(classifyNumberFormat('General'), { kind: 'general' });
    assert.deepEqual(classifyNumberFormat('[h]:mm'), { kind: 'time', format: 'hh:mm' });
    assert.deepEqual(classifyNumberFormat('h:mm AM/PM'), { kind: 'time', format: 'hh:mm' });
    assert.deepEqual(classifyNumberFormat('yyyy-mm-dd'), { kind: 'date' });
    assert.deepEqual(classifyNumberFormat('#,##0.00;(#,##0.00)'), { kind: 'number', format: 'decimal', precision: 2 });
    assert.deepEqual(classifyNumberFormat('0'), { kind: 'number', format: 'decimal', precision: 0 });
  });
});

describe('xlsx-import: formula translation, mapping layers, and validation', () => {
  const makeCtx = (cells, cellMapEntries, formFields, definedNames = []) => {
    const targetSheet = { name: 'Sheet1', cells: new Map(cells.map((c) => [c.address, c])) };
    const cellToField = new Map(cellMapEntries);
    const definedNamesMap = new Map(definedNames.map((d) => [d.name.toLowerCase(), d]));
    return {
      targetSheet,
      cellToField,
      formDef: { fields: formFields },
      definedNamesMap,
    };
  };

  it('translates arithmetic, aggregates, ROUND, percents, blank guards, IFERROR, and all midnight-rollover patterns', () => {
    const fields = [
      { name: 'out_t', type: 'input', widget: 'text' },
      { name: 'in_t', type: 'input', widget: 'text' },
      { name: 'leg1_x', type: 'input', widget: 'text' },
      { name: 'leg2_x', type: 'input', widget: 'text' },
      { name: 'leg3_x', type: 'input', widget: 'text' },
      { name: 'leg4_x', type: 'input', widget: 'text' },
    ];
    const ctx = makeCtx(
      [
        { address: 'B2', numberFormat: { kind: 'time', format: 'hh:mm' } },
        { address: 'B3', numberFormat: { kind: 'time', format: 'hh:mm' } },
        { address: 'C1', value: 10 },
        { address: 'C2', value: null }, // blank spacer
        { address: 'C3', value: 20 },
        { address: 'C4', value: 30 },
        { address: 'C5', value: 40 },
      ],
      [
        ['B2', { field: 'out_t' }],
        ['B3', { field: 'in_t' }],
        ['C1', { field: 'leg1_x' }],
        ['C3', { field: 'leg2_x' }],
        ['C4', { field: 'leg3_x' }],
        ['C5', { field: 'leg4_x' }],
      ],
      fields,
    );

    assert.equal(translateExcelFormula('MOD(B3-B2,1)', ctx).formula, 'TIME_DIFF(in_t, out_t)');
    assert.equal(translateExcelFormula('MOD(B3-B2,1)', ctx).format, 'hh:mm');
    assert.equal(translateExcelFormula('IF(B3<B2, B3+1-B2, B3-B2)*24', ctx).formula, 'TIME_DIFF(in_t, out_t)');
    assert.equal(translateExcelFormula('IF(B3<B2, B3+1-B2, B3-B2)*24', ctx).format, 'decimal');
    assert.equal(translateExcelFormula('ROUND(MOD(B3-B2,1)*24, 1)', ctx).format, 'TENTHS');
    assert.equal(translateExcelFormula('MROUND(MOD(B3-B2,1)*24, 0.1)', ctx).format, 'TENTHS');
    assert.equal(translateExcelFormula('ROUND(MOD(B3-B2,1)*24, 2)', ctx).formula, 'ROUND(TIME_DIFF(in_t, out_t), 2)');
    assert.equal(translateExcelFormula('ROUND(MOD(B3-B2,1)*24, 2)', ctx).precision, 2);
    assert.equal(translateExcelFormula('(B3-B2)+(B3<B2)', ctx).formula, 'TIME_DIFF(in_t, out_t)');
    assert.equal(translateExcelFormula('(B3-B2)+IF(B3<B2,1,0)', ctx).formula, 'TIME_DIFF(in_t, out_t)');
    assert.equal(translateExcelFormula('B3-B2', ctx).formula, 'TIME_DIFF(in_t, out_t)');

    // Blank guards & IFERROR
    assert.equal(
      translateExcelFormula('IF(OR(B2="",B3=""),"",ROUND(MOD(B3-B2,1)*24,1))', ctx).formula,
      'TIME_DIFF(in_t, out_t)',
    );
    assert.equal(
      translateExcelFormula('IF(AND(B2<>"",B3<>""),MOD(B3-B2,1),"")', ctx).formula,
      'TIME_DIFF(in_t, out_t)',
    );
    assert.equal(
      translateExcelFormula('IF(COUNT(C1:C5)=0,"",AVERAGE(C1:C5))', ctx).formula,
      'AVG(leg*_x)',
    );
    assert.equal(
      translateExcelFormula('IFERROR(SUM(C1:C4), 0)', ctx).formula,
      'SUM(leg1_x..leg3_x)',
    );
    assert.equal(translateExcelFormula('MIN(C1,C3) + 5%', ctx).formula, 'MIN(leg1_x, leg2_x) + 0.05');

    // Unsupported functions fail cleanly
    const bad = translateExcelFormula('VLOOKUP(C1, C1:C5, 2, FALSE)', ctx);
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'unsupported_function');
    assert.throws(() => parseExcelFormula(''), /empty/);
  });

  it('respects mapping precedence (map > field.cell > definedName > auto), incompatible widgets, overwrite, and field.cell validation', () => {
    const wbBuf = buildSyntheticXlsx({
      definedNames: [{ name: 'total_field', formula: 'Sheet1!$B$2' }],
      sheets: [
        {
          name: 'Sheet1',
          cells: [
            { r: 'A1', v: '10' },
            { r: 'A2', v: '20' },
            { r: 'B1', f: '=A1+A2' },
            { r: 'B2', f: '=A1*2' },
            { r: 'B3', f: '=A1+1' },
          ],
        },
      ],
    });

    const formDef = {
      id: 'demo-import',
      title: 'Demo Import',
      template: 't.pdf',
      fields: [
        { name: 'a', label: 'A', type: 'input', widget: 'text', source: 'data', cell: 'A1' },
        { name: 'b', label: 'B', type: 'input', widget: 'text', source: 'data', cell: 'A2' },
        { name: 'existing_calc', label: 'Existing', type: 'calculated', widget: 'text', source: 'data', cell: 'B1', formula: 'a' },
        { name: 'total_field', label: 'Total', type: 'input', widget: 'text', source: 'data' },
        { name: 'sig', label: 'Sig', type: 'input', widget: 'signature', source: 'data', cell: 'B3' },
      ],
    };

    const res1 = importExcelFormulas({ workbookBuffer: wbBuf, formDef, overwrite: false });
    assert.equal(res1.valid, true);
    assert.equal(res1.applied.length, 1);
    assert.equal(res1.applied[0].field, 'total_field');
    assert.equal(res1.applied[0].formula, 'a * 2');
    assert.equal(res1.skipped.find((s) => s.field === 'existing_calc').reason, 'existing_formula');
    assert.equal(res1.skipped.find((s) => s.field === 'sig').reason, 'incompatible_widget');

    const res2 = importExcelFormulas({ workbookBuffer: wbBuf, formDef, overwrite: true });
    assert.equal(res2.applied.some((a) => a.field === 'existing_calc' && a.formula === 'a + b'), true);

    assert.throws(
      () =>
        validateFormDefinition({
          id: 'bad-cell',
          title: 'Bad Cell',
          template: 't.pdf',
          fields: [{ name: 'a', type: 'input', widget: 'text', source: 'data', cell: 'NOT_A_CELL' }],
        }),
      /valid A1 cell reference/,
    );
  });

  it('catches formula cycles and forward stage references via validateFormDefinition', () => {
    const wbBuf = buildSyntheticXlsx({
      sheets: [
        {
          name: 'Sheet1',
          cells: [
            { r: 'A1', f: '=B1+1' },
            { r: 'B1', f: '=A1+1' },
          ],
        },
      ],
    });
    const formDef = {
      id: 'cycle-form',
      title: 'Cycle Form',
      template: 't.pdf',
      fields: [
        { name: 'x', type: 'input', widget: 'text', source: 'data', cell: 'A1' },
        { name: 'y', type: 'input', widget: 'text', source: 'data', cell: 'B1' },
      ],
    };
    const res = importExcelFormulas({ workbookBuffer: wbBuf, formDef });
    assert.equal(res.valid, false);
    assert.ok(res.validationErrors.some((e) => /cycle/.test(e)));
  });
});

describe('Tech Log Form 1 full workbook round-trip equivalence & CLI E2E', () => {
  function buildForm1Workbook() {
    const legCols = ['C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const cells = [
      { r: 'B2', t: 'inlineStr', is: 'Airframe Hours - To Date' },
      { r: 'C2', v: '4521.3' },
      { r: 'B3', t: 'inlineStr', is: 'Airframe Hours - This Page' },
      { r: 'C3', s: 1, f: '=SUM(C17:J17)' },
      { r: 'B4', t: 'inlineStr', is: 'Airframe Hours - Total' },
      { r: 'C4', s: 1, f: '=C2+C3' },

      { r: 'D2', t: 'inlineStr', is: 'Aircraft Landings - To Date' },
      { r: 'E2', v: '3110' },
      { r: 'D3', t: 'inlineStr', is: 'Aircraft Landings - This Page' },
      { r: 'E3', s: 2, f: '=SUM(C18:J19)' },
      { r: 'D4', t: 'inlineStr', is: 'Aircraft Landings - Total' },
      { r: 'E4', s: 2, f: '=E2+E3' },

      { r: 'F2', t: 'inlineStr', is: 'APU - To Date' },
      { r: 'G2', v: '1800.1' },
      { r: 'F3', t: 'inlineStr', is: 'APU - This Page' },
      { r: 'G3', v: '2.3' },
      { r: 'F4', t: 'inlineStr', is: 'APU - Total' },
      { r: 'G4', s: 1, f: '=G2+G3' },

      { r: 'B8', t: 'inlineStr', is: 'Duty Stop' },
      { r: 'B9', t: 'inlineStr', is: 'Duty Start' },
      { r: 'B10', t: 'inlineStr', is: 'Duty Total Time' },
      { r: 'B11', t: 'inlineStr', is: 'Block IN' },
      { r: 'B12', t: 'inlineStr', is: 'Block OUT' },
      { r: 'B13', t: 'inlineStr', is: 'Total Block' },
      { r: 'B14', t: 'inlineStr', is: 'Hobbs IN' },
      { r: 'B15', t: 'inlineStr', is: 'Hobbs OUT' },
      { r: 'B16', t: 'inlineStr', is: 'Total Flight' },
      // Notice leg flight_total is in row 17 in this sheet for Airframe Hours SUM(C17:J17)
    ];

    // Put leg headers in row 7 and flight_total in row 17, landings_day/night in rows 18/19
    cells.push(
      { r: 'B17', t: 'inlineStr', is: 'Total Flight' },
      { r: 'B18', t: 'inlineStr', is: 'Landings Day' },
      { r: 'B19', t: 'inlineStr', is: 'Landings Night' },
    );
    // Remove duplicate row 16 label so autoMap maps Total Flight -> row 17
    const label16Idx = cells.findIndex((c) => c.r === 'B16');
    cells.splice(label16Idx, 1);

    legCols.forEach((col, idx) => {
      const leg = idx + 1;
      cells.push({ r: `${col}7`, t: 'inlineStr', is: `Leg ${leg}` });
      cells.push({ r: `${col}8`, s: 3 });
      cells.push({ r: `${col}9`, s: 3 });
      cells.push({
        r: `${col}10`,
        f: idx === 0
          ? { t: 'shared', si: '0', ref: 'C10:J10', text: '=IF(OR(C8="",C9=""),"",ROUND(MOD(C8-C9,1)*24,1))' }
          : { t: 'shared', si: '0' },
      });
      cells.push({ r: `${col}11`, s: 3 });
      cells.push({ r: `${col}12`, s: 3 });
      cells.push({
        r: `${col}13`,
        f: idx === 0
          ? { t: 'shared', si: '1', ref: 'C13:J13', text: '=IF(OR(C11="",C12=""),"",ROUND(MOD(C11-C12,1)*24,1))' }
          : { t: 'shared', si: '1' },
      });
      cells.push({
        r: `${col}17`,
        s: 1,
        f: idx === 0
          ? { t: 'shared', si: '2', ref: 'C17:J17', text: '=IF(OR(C14="",C15=""),"",C14-C15)' }
          : { t: 'shared', si: '2' },
      });
    });

    const mapping = {
      sheet: 'Form 1',
      cells: {
        C2: 'airframe_hours_to_date',
        C3: 'airframe_hours_this_page',
        C4: 'airframe_hours_total',
        E2: 'aircraft_landings_to_date',
        E3: 'aircraft_landings_this_page',
        E4: 'aircraft_landings_total',
        G2: 'apu_to_date',
        G3: 'apu_this_page',
        G4: 'apu_total',
      },
      grids: [
        {
          columns: { 1: 'C', 2: 'D', 3: 'E', 4: 'F', 5: 'G', 6: 'H', 7: 'I', 8: 'J' },
          rows: {
            duty_stop: 8,
            duty_start: 9,
            duty_total: 10,
            block_in: 11,
            block_out: 12,
            block_total: 13,
            hobbs_in: 14,
            hobbs_out: 15,
            flight_total: 17,
            landings_day: 18,
            landings_night: 19,
          },
        },
      ],
    };

    const buf = buildSyntheticXlsx({
      customNumFmts: [{ id: 164, code: '0.0' }, { id: 165, code: '0' }],
      cellXfs: [{ numFmtId: 0 }, { numFmtId: 164 }, { numFmtId: 165 }, { numFmtId: 20 }],
      sheets: [{ name: 'Form 1', cells }],
    });
    return { buf, mapping };
  }

  it('reproduces all 29 Tech Log Form 1 calculated outputs identically via both explicit mapping and autoMap', () => {
    const handForm1 = loadRegistry(FORMS_DIR).get('tech-log-form1').def;
    const stripped = structuredClone(handForm1);
    for (const f of stripped.fields) {
      if (f.type === 'calculated') {
        f.type = 'input';
        delete f.formula;
        delete f.format;
        delete f.precision;
      }
    }

    const { buf, mapping } = buildForm1Workbook();
    const expected = evaluateFormFormulas(handForm1, form1Values());

    const explicitRes = importExcelFormulas({ workbookBuffer: buf, formDef: stripped, mapping });
    assert.equal(explicitRes.valid, true, explicitRes.validationErrors.join('\n'));
    assert.equal(explicitRes.applied.length, 29);
    assert.deepEqual(evaluateFormFormulas(explicitRes.formDef, form1Values()), expected);

    const autoRes = importExcelFormulas({ workbookBuffer: buf, formDef: stripped, autoMap: true });
    assert.equal(autoRes.valid, true, autoRes.validationErrors.join('\n'));
    assert.equal(autoRes.applied.length, 29);
    assert.deepEqual(evaluateFormFormulas(autoRes.formDef, form1Values()), expected);
  });

  it('runs scripts/import-formulas.mjs end-to-end (--inspect, --emit-map, dry-run, --write --record-cells, and re-import)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-xlsx-cli-'));
    try {
      const { buf } = buildForm1Workbook();
      const xlsxPath = path.join(dir, 'form1.xlsx');
      const formPath = path.join(dir, 'form.json');
      const mapOutPath = path.join(dir, 'starter-map.json');
      writeFileSync(xlsxPath, buf);

      const handForm1 = loadRegistry(FORMS_DIR).get('tech-log-form1').def;
      const stripped = structuredClone(handForm1);
      for (const f of stripped.fields) {
        if (f.type === 'calculated') {
          f.type = 'input';
          delete f.formula;
          delete f.format;
          delete f.precision;
        }
      }
      const originalText = JSON.stringify(stripped, null, 2);
      writeFileSync(formPath, originalText);

      // 1. --inspect --json
      const inspectOut = JSON.parse(
        execFileSync(process.execPath, [CLI_PATH, xlsxPath, '--inspect', '--json'], { encoding: 'utf8' }),
      );
      assert.equal(inspectOut.sheets[0].name, 'Form 1');
      assert.equal(inspectOut.sheets[0].formulaCount, 29);

      // 2. Dry-run + --emit-map does not mutate form.json
      const dryOut = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, xlsxPath, '--form', formPath, '--auto', '--emit-map', mapOutPath, '--json'],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(dryOut.wrote, false);
      assert.equal(dryOut.applied.length, 29);
      assert.equal(readFileSync(formPath, 'utf8'), originalText);
      const emittedMap = JSON.parse(readFileSync(mapOutPath, 'utf8'));
      assert.equal(emittedMap.cells.C3, 'airframe_hours_this_page');

      // 3. --write --record-cells updates form.json with field.cell
      const writeOut = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, xlsxPath, '--form', formPath, '--auto', '--record-cells', '--write', '--json'],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(writeOut.wrote, true);
      assert.equal(writeOut.valid, true);
      const writtenDef = JSON.parse(readFileSync(formPath, 'utf8'));
      assert.equal(writtenDef.fields.find((f) => f.name === 'airframe_hours_this_page').cell, 'C3');

      // 4. Subsequent re-import without --map or --auto uses recorded field.cell
      const reimportOut = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_PATH, xlsxPath, '--form', formPath, '--overwrite', '--json'],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(reimportOut.applied.length, 29);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
