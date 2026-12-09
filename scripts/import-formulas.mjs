// Usage:
//   npm run import-formulas -- <workbook.xlsx> [--sheet <name>] [--inspect] [--json]
//   npm run import-formulas -- <workbook.xlsx> --form <form.json> [--sheet <name>] [--map <mapping.json>]
//     [--auto] [--overwrite] [--record-cells] [--emit-map <out.json>] [--write] [--json]

import { readFileSync, writeFileSync } from 'node:fs';
import {
  buildStarterMapping,
  formatFormJson,
  importExcelFormulas,
  inspectWorkbook,
} from '../src/forms/xlsx-import.js';

function parseArgs(argv) {
  const opts = {
    workbook: null,
    form: null,
    sheet: null,
    map: null,
    emitMap: null,
    inspect: false,
    auto: false,
    overwrite: false,
    recordCells: false,
    write: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--inspect') opts.inspect = true;
    else if (arg === '--auto') opts.auto = true;
    else if (arg === '--overwrite') opts.overwrite = true;
    else if (arg === '--record-cells') opts.recordCells = true;
    else if (arg === '--write') opts.write = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--form') opts.form = argv[++i];
    else if (arg === '--sheet') opts.sheet = argv[++i];
    else if (arg === '--map') opts.map = argv[++i];
    else if (arg === '--emit-map') opts.emitMap = argv[++i];
    else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!opts.workbook) {
      opts.workbook = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return opts;
}

function usage() {
  console.error(
    'Usage:\n' +
      '  import-formulas <workbook.xlsx> [--sheet <name>] [--inspect] [--json]\n' +
      '  import-formulas <workbook.xlsx> --form <form.json> [--sheet <name>] [--map <mapping.json>] [--auto] [--overwrite] [--record-cells] [--emit-map <out.json>] [--write] [--json]',
  );
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  usage();
  process.exit(2);
}

if (!opts.workbook) {
  usage();
  process.exit(2);
}

const workbookBuffer = readFileSync(opts.workbook);

if (opts.inspect || !opts.form) {
  if (!opts.inspect && !opts.form) {
    // Default to inspect when --form is omitted
    opts.inspect = true;
  }
  const info = inspectWorkbook(workbookBuffer, { sheet: opts.sheet });
  if (opts.json) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    for (const s of info.sheets) {
      console.log(`Sheet "${s.name}" (${s.cellCount} cells, ${s.formulaCount} formulas):`);
      for (const f of s.formulas) {
        console.log(`  ${f.cell}\t=${f.formula}`);
      }
    }
    if (info.definedNames.length) {
      console.log(`Defined names (${info.definedNames.length}):`);
      for (const dn of info.definedNames) {
        console.log(`  ${dn.name} = ${dn.formula}`);
      }
    }
  }
  process.exit(0);
}

const formDef = JSON.parse(readFileSync(opts.form, 'utf8'));

if (opts.emitMap) {
  const starter = buildStarterMapping({
    workbookBuffer,
    formDef,
    sheet: opts.sheet,
    autoMap: true,
  });
  writeFileSync(opts.emitMap, `${JSON.stringify(starter, null, 2)}\n`);
  if (!opts.json) {
    console.log(`Wrote starter mapping to ${opts.emitMap} (${Object.keys(starter.cells).length} cells mapped, ${starter.unmappedFormulas.length} unmapped formulas)`);
  }
}

const mapping = opts.map ? JSON.parse(readFileSync(opts.map, 'utf8')) : null;
const result = importExcelFormulas({
  workbookBuffer,
  formDef,
  sheet: opts.sheet,
  mapping,
  autoMap: opts.auto,
  overwrite: opts.overwrite,
  recordCells: opts.recordCells,
});

let wrote = false;
if (opts.write) {
  if (!result.valid || result.validationErrors.length > 0) {
    if (opts.json) {
      console.log(JSON.stringify({ ...result, wrote: false }, null, 2));
    } else {
      console.error('Refusing to write form.json because validation failed:');
      for (const e of result.validationErrors) console.error(`  - ${e}`);
    }
    process.exit(1);
  }
  writeFileSync(opts.form, formatFormJson(result.formDef));
  wrote = true;
}

if (opts.json) {
  const { formDef: _omit, ...summary } = result;
  console.log(JSON.stringify({ ...summary, wrote }, null, 2));
} else {
  console.log(`Sheet "${result.sheet}": ${result.applied.length} applied, ${result.skipped.length} skipped, ${result.unmappedFormulas.length} unmapped formula(s)`);
  for (const a of result.applied) {
    const prec = a.precision !== undefined ? ` precision=${a.precision}` : '';
    console.log(`  + ${a.cell} -> ${a.field}: ${a.formula} [${a.format}${prec}] (${a.source})`);
  }
  for (const s of result.skipped) {
    console.log(`  - ${s.cell} (${s.field}): ${s.reason} — ${s.detail}`);
  }
  for (const u of result.unmappedFormulas) {
    console.log(`  ? ${u.cell}: =${u.formula} (unmapped)`);
  }
  for (const w of result.warnings) {
    console.log(`  ! ${w}`);
  }
  console.log(`Validation: ${result.valid ? 'OK' : `FAILED (${result.validationErrors.join('; ')})`}`);
  if (wrote) console.log(`Updated ${opts.form}`);
  else if (!opts.write) console.log('Dry-run only (pass --write to update form.json).');
}

if (!result.valid) process.exit(1);
