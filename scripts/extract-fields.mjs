// Usage: npm run extract-fields -- path/to/template.pdf [--json]
// Lists AcroForm fields (name, type, page, rect) so they can be copied into a
// form.json. Also reports when the /AcroForm dictionary exists but is empty.
import { readFileSync } from 'node:fs';
import { extractAcroFields } from '../src/pdf/inspect.js';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('usage: extract-fields <template.pdf> [--json]');
  process.exit(2);
}

const info = await extractAcroFields(readFileSync(file));
if (flag === '--json') {
  console.log(JSON.stringify(info, null, 2));
} else {
  console.log(`${file}: ${info.pageCount} page(s), AcroForm dictionary: ${info.hasAcroForm ? 'yes' : 'no'}`);
  console.log(`AcroForm fields: ${info.fields.length}`);
  for (const f of info.fields) {
    console.log(`  ${f.name}\t${f.type}\tpage ${f.page}\t[${f.rect.map((n) => n.toFixed(1)).join(', ')}]`);
  }
}
