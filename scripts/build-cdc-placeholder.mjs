// Generates forms/cdc-attachment-a/template.pdf: a placeholder AcroForm with the
// same field names as forms/cdc-attachment-a/form.json. Replace the output with
// the real template from AB-Jets/cdc-attestation once that repo is accessible;
// form.json field names must match the AcroForm names in whichever template is used.
import { writeFileSync, readFileSync } from 'node:fs';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const formDir = new URL('../forms/cdc-attachment-a/', import.meta.url);
const def = JSON.parse(readFileSync(new URL('form.json', formDir), 'utf8'));
const FIXED_DATE = new Date('2026-01-01T00:00:00Z');

const doc = await PDFDocument.create({ updateMetadata: false });
doc.setTitle('Attachment A (placeholder template)');
doc.setProducer('ready-for-forms scripts/build-cdc-placeholder.mjs');
doc.setCreationDate(FIXED_DATE);
doc.setModificationDate(FIXED_DATE);

const page = doc.addPage([612, 792]);
const font = await doc.embedFont(StandardFonts.Helvetica);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const form = doc.getForm();
const text = (s, x, y, size = 9, f = font) => page.drawText(s, { x, y, size, font: f, color: rgb(0, 0, 0) });

text('ATTACHMENT A', 36, 750, 14, bold);
text('Combined Passenger Disclosure and Attestation', 36, 732, 11, bold);
page.drawRectangle({ x: 36, y: 700, width: 540, height: 20, color: rgb(1, 0.93, 0.8) });
text('PLACEHOLDER TEMPLATE - replace with the template PDF from AB-Jets/cdc-attestation.', 42, 706, 9, bold);

const layout = {
  operator: { label: 'Operator', x: 36, y: 650, w: 260 },
  tail_number: { label: 'Aircraft (N-number)', x: 316, y: 650, w: 120 },
  flight_date: { label: 'Date of flight (YYYY-MM-DD)', x: 456, y: 650, w: 120 },
  departure_airport: { label: 'Departure airport', x: 36, y: 605, w: 260 },
  arrival_airport: { label: 'Arrival airport (United States)', x: 316, y: 605, w: 260 },
  passenger_name: { label: 'Passenger full name', x: 36, y: 545, w: 540 },
  attest_vaccinated: { label: 'I attest that I am fully vaccinated against COVID-19 as defined in the Order.', x: 36, y: 480 },
  attest_excepted: { label: 'I attest that I qualify for an exception under the Order and will comply with its conditions.', x: 36, y: 455 },
  on_behalf_of: { label: 'If signing on behalf of another passenger, your relationship to them', x: 36, y: 395, w: 540 },
  signature: { label: 'Signature', x: 36, y: 310, w: 330, h: 50 },
  signer_name: { label: 'Printed name of signer', x: 36, y: 255, w: 330 },
  signed_date: { label: 'Date signed (YYYY-MM-DD)', x: 386, y: 255, w: 190 },
};

text('Flight information', 36, 680, 10, bold);
text('Passenger', 36, 585, 10, bold);
text('Attestation (check one)', 36, 510, 10, bold);
text('Signature', 36, 425, 10, bold);

for (const field of def.fields) {
  const l = layout[field.name];
  if (!l) throw new Error(`No placeholder layout for ${field.name}`);
  if (field.widget === 'checkbox') {
    form.createCheckBox(field.name).addToPage(page, { x: l.x, y: l.y, width: 12, height: 12 });
    text(l.label, l.x + 20, l.y + 2);
    continue;
  }
  const h = l.h || 18;
  text(l.label, l.x, l.y + h + 3, 8);
  if (field.widget === 'signature') {
    // The fill step removes the signature field, so the box must be page content.
    page.drawRectangle({ x: l.x, y: l.y, width: l.w, height: h, borderColor: rgb(0, 0, 0), borderWidth: 0.75 });
  }
  form.createTextField(field.name).addToPage(page, { x: l.x, y: l.y, width: l.w, height: h, borderWidth: 0.75 });
}

form.updateFieldAppearances(font);
const out = new URL('template.pdf', formDir);
writeFileSync(out, await doc.save({ useObjectStreams: false }));
console.log(`wrote ${out.pathname} with ${form.getFields().length} AcroForm fields`);
