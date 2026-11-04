// In-memory fillable PDF + definition for exercising the generic AcroForm path.
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { handlerFor } from '../../src/forms/handlers.js';
import { fakeSignaturePng } from './values.js';

export const demoDef = {
  id: 'demo-acro',
  title: 'Demo AcroForm',
  version: 1,
  template: 'template.pdf',
  email: { subject: 'Demo - {crew_name}', body: 'Demo for {crew_name}', filename: 'demo-{crew_name}-{flight_date}.pdf' },
  fields: [
    { name: 'crew_name', label: 'Crew name', type: 'input', widget: 'text', source: 'acroform', acroName: ['crew_name', 'crew_name_copy'], required: true },
    { name: 'flight_date', label: 'Flight date', type: 'input', widget: 'date', source: 'acroform', required: true },
    { name: 'fit_for_duty', label: 'Fit for duty', type: 'input', widget: 'checkbox', source: 'acroform' },
    {
      name: 'seat',
      label: 'Seat',
      type: 'input',
      widget: 'radio',
      source: 'acroform',
      acroName: 'seat_group',
      options: [
        { value: 'left', acroValue: 'Left' },
        { value: 'right', acroValue: 'Right' },
      ],
    },
    { name: 'role', label: 'Role', type: 'input', widget: 'select', source: 'data', options: ['', 'PIC', 'SIC'] },
    { name: 'signature', label: 'Signature', type: 'input', widget: 'signature', source: 'acroform', acroName: 'sig_box' },
  ],
};

export async function demoForm({ flatten = true } = {}) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  form.createTextField('crew_name').addToPage(page, { x: 50, y: 700, width: 200, height: 18 });
  form.createTextField('crew_name_copy').addToPage(page, { x: 50, y: 300, width: 200, height: 18 });
  form.createTextField('flight_date').addToPage(page, { x: 300, y: 700, width: 120, height: 18 });
  form.createCheckBox('fit_for_duty').addToPage(page, { x: 50, y: 650, width: 12, height: 12 });
  const seat = form.createRadioGroup('seat_group');
  seat.addOptionToPage('Left', page, { x: 50, y: 600, width: 12, height: 12 });
  seat.addOptionToPage('Right', page, { x: 100, y: 600, width: 12, height: 12 });
  form.createTextField('sig_box').addToPage(page, { x: 50, y: 500, width: 200, height: 40 });
  const templateBytes = Buffer.from(await doc.save());
  const def = { ...demoDef, flatten };
  return {
    def,
    templateBytes,
    templateSha256: createHash('sha256').update(templateBytes).digest('hex'),
    handler: handlerFor(def),
    fieldsByName: new Map(def.fields.map((f) => [f.name, f])),
  };
}

export const demoValues = () => ({
  crew_name: 'Alex Testpilot',
  flight_date: '2026-11-03',
  fit_for_duty: true,
  seat: 'left',
  role: 'PIC',
  signature: fakeSignaturePng(),
});
