#!/usr/bin/env node
// Build (or verify) Ready 4 Forms starter forms from declarative specs
// (Issue #84 Phase 1B). Specs live in forms/starter-specs/*.mjs and each
// default-exports an authoring spec consumed by scripts/lib/form-layout.js.
//
// Usage:
//   node scripts/build-starter-forms.mjs                 # build all specs in forms/starter-specs
//   node scripts/build-starter-forms.mjs path/to/x.mjs  # build explicit spec file(s)
//   node scripts/build-starter-forms.mjs --spec a.mjs --spec b.mjs
//   node scripts/build-starter-forms.mjs --specs-dir dir --out-dir dir
//   node scripts/build-starter-forms.mjs --check        # verify on-disk assets match specs

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileStarterForm } from './lib/form-layout.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SPECS_DIR = path.join(REPO_ROOT, 'forms', 'starter-specs');
const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'forms');

function parseArgs(argv) {
  const opts = { specs: [], specsDir: DEFAULT_SPECS_DIR, outDir: DEFAULT_OUT_DIR, check: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--spec') {
      i += 1;
      if (!argv[i]) throw new Error('--spec requires a path argument');
      opts.specs.push(path.resolve(argv[i]));
    } else if (arg.startsWith('--spec=')) opts.specs.push(path.resolve(arg.slice('--spec='.length)));
    else if (arg === '--specs-dir') {
      i += 1;
      if (!argv[i]) throw new Error('--specs-dir requires a path argument');
      opts.specsDir = path.resolve(argv[i]);
    } else if (arg.startsWith('--specs-dir=')) opts.specsDir = path.resolve(arg.slice('--specs-dir='.length));
    else if (arg === '--out-dir') {
      i += 1;
      if (!argv[i]) throw new Error('--out-dir requires a path argument');
      opts.outDir = path.resolve(argv[i]);
    } else if (arg.startsWith('--out-dir=')) opts.outDir = path.resolve(arg.slice('--out-dir='.length));
    else if (arg.startsWith('-')) throw new Error(`Unknown option "${arg}"`);
    else opts.specs.push(path.resolve(arg));
  }
  return opts;
}

const HELP = `Usage: node scripts/build-starter-forms.mjs [options] [spec.mjs ...]

Options:
  --spec <path>       Compile an explicit spec file (repeatable)
  --specs-dir <dir>   Directory to discover *.mjs specs (default: forms/starter-specs)
  --out-dir <dir>     Output directory for <id>/template.pdf + <id>/form.json (default: forms)
  --check             Verify compiled assets match the specs; write nothing, exit non-zero on drift
  -h, --help          Show this help
`;

function discoverSpecFiles(specsDir) {
  if (!existsSync(specsDir)) return [];
  return readdirSync(specsDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .map((name) => path.join(specsDir, name));
}

async function loadSpec(file) {
  const mod = await import(pathToFileURL(file).href);
  const spec = mod.default ?? mod.spec;
  if (!spec || typeof spec !== 'object') {
    throw new Error(`${path.relative(REPO_ROOT, file)}: spec module must default-export (or export "spec") an object`);
  }
  return spec;
}

function formJsonFor(def) {
  return `${JSON.stringify(def, null, 2)}\n`;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    process.exit(0);
  }

  let specFiles = opts.specs;
  if (specFiles.length === 0) {
    specFiles = discoverSpecFiles(opts.specsDir);
    if (specFiles.length === 0) {
      console.log(`No starter-form specs found in ${path.relative(REPO_ROOT, opts.specsDir) || opts.specsDir} — nothing to build.`);
      process.exit(0);
    }
  }

  let failures = 0;
  for (const file of specFiles) {
    const rel = path.relative(REPO_ROOT, file) || file;
    try {
      const spec = await loadSpec(file);
      const { def, pdfBytes, templateSha256 } = await compileStarterForm(spec);
      const outDir = path.join(opts.outDir, def.id);
      const templatePath = path.join(outDir, 'template.pdf');
      const jsonPath = path.join(outDir, 'form.json');
      const formJson = formJsonFor(def);

      if (opts.check) {
        const problems = [];
        if (!existsSync(templatePath)) problems.push('template.pdf is missing');
        else if (!readFileSync(templatePath).equals(pdfBytes)) problems.push('template.pdf is out of date');
        if (!existsSync(jsonPath)) problems.push('form.json is missing');
        else if (readFileSync(jsonPath, 'utf8') !== formJson) problems.push('form.json is out of date');
        if (problems.length > 0) {
          failures += 1;
          console.error(`✗ ${rel} → ${def.id}: ${problems.join('; ')}`);
        } else {
          console.log(`✓ ${rel} → ${def.id} (sha256 ${templateSha256.slice(0, 12)}…) up to date`);
        }
        continue;
      }

      mkdirSync(outDir, { recursive: true });
      writeFileSync(templatePath, pdfBytes);
      writeFileSync(jsonPath, formJson);
      const outRel = path.join(path.relative(REPO_ROOT, opts.outDir) || '.', def.id);
      console.log(`✓ ${rel} → ${outRel}/ (${def.fields.length} fields, sha256 ${templateSha256.slice(0, 12)}…)`);
    } catch (err) {
      failures += 1;
      console.error(`✗ ${rel}: ${err.message}`);
    }
  }

  if (failures > 0) {
    console.error(`${failures} of ${specFiles.length} starter-form spec(s) failed.`);
    process.exit(1);
  }
  console.log(opts.check
    ? `All ${specFiles.length} starter-form spec(s) verified.`
    : `Built ${specFiles.length} starter-form spec(s) into ${path.relative(REPO_ROOT, opts.outDir) || opts.outDir}.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});