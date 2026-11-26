// Fake duty-assignment letters for trying batch signing. Fake names only; nothing here is a real assignment.
//   npm run sample:letters          writes OUT_DIR/letters/*.pdf (default ./out/letters)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fakeLetterPdf } from '../test/batch/fixtures.js';

const dir = path.join(process.env.OUT_DIR || 'out', 'letters');
mkdirSync(dir, { recursive: true });

const letters = [
  { pilot: 'A. Testpilot', pages: 1 },
  { pilot: 'B. Samplecopilot', pages: 2 },
  { pilot: 'C. Fakeaviator', pages: 1 },
  { pilot: 'D. Mockflyer', pages: 1 },
];

for (const letter of letters) {
  const file = path.join(dir, `Duty Assignment - ${letter.pilot}.pdf`);
  writeFileSync(file, await fakeLetterPdf(letter));
  console.log(file);
}
