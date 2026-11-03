// Ported from AB-Jets/cdc-attestation src/pdf.js. AcroForm names come from forms/cdc-attachment-a/form.json.
import { PDFDocument, PDFName, PDFRef, StandardFonts } from 'pdf-lib';
import { travelerOf, subjectFor } from './validate.js';

/** Resolve { printedName: ['Name', 'Name3'], option: 'Selection', ... } and radio /Opt labels from the form definition. */
export function acroMap(def) {
  const byName = new Map(def.fields.map((f) => [f.name, f]));
  const one = (name) => {
    const f = byName.get(name);
    if (!f || f.source !== 'acroform') throw new Error(`cdc-attachment-a: ${name} must be an acroform field`);
    return [].concat(f.acroName || f.name);
  };
  const [attestee, printedName] = one('printedName');
  return {
    attestee,
    printedName,
    option: one('option')[0],
    behalfOf: one('behalfOf')[0],
    signature: one('signature')[0],
    signDate: one('signDate')[0],
    radio: Object.fromEntries(byName.get('option').options.map((o) => [o.value, o.acroValue])),
  };
}

export async function buildPdf(form, d, submittedAt = new Date()) {
  const { def, templateBytes } = form;
  const FIELDS = acroMap(def);
  const doc = await PDFDocument.load(templateBytes);
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const fb = await doc.embedFont(StandardFonts.HelveticaBold);
  const acro = doc.getForm();
  acro.getTextField(FIELDS.attestee).setText(d.printedName);
  acro.getRadioGroup(FIELDS.option).select(FIELDS.radio[d.option]);
  acro.getTextField(FIELDS.behalfOf).setText(d.option === 'behalf' ? d.behalfOf : '');
  acro.getTextField(FIELDS.printedName).setText(d.printedName);
  acro.getTextField(FIELDS.signDate).setText(d.signDate);
  // "Signature" is a /Sig (digital-signature) field, which cannot hold an image. Draw the finger-signature PNG
  // inside its rectangle and remove the empty /Sig widget so viewers don't show an unsigned "sign here" box over it.
  const sig = acro.getSignature(FIELDS.signature);
  const w = sig.acroField.getWidgets()[0];
  const r = w.getRectangle();
  const page = doc.getPages().find((p) => p.ref === w.P()) || doc.getPage(0);
  acro.removeField(sig);
  const png = await doc.embedPng(Buffer.from(d.signature.split(',')[1], 'base64'));
  const sc = Math.min(r.width / png.width, r.height / png.height);
  page.drawImage(png, { x: r.x + 2, y: r.y, width: png.width * sc, height: png.height * sc });
  acro.updateFieldAppearances(f);
  acro.flatten(); // bake field appearances into page content and drop the AcroForm; nothing stays editable
  doc.catalog.delete(PDFName.of('AcroForm'));
  // pdf-lib leaves dangling widget refs (radio kids) in /Annots; drop any annotation that no longer resolves.
  for (const pg of doc.getPages()) {
    const annots = pg.node.Annots();
    if (!annots) continue;
    for (let i = annots.size() - 1; i >= 0; i--) {
      const ref = annots.get(i);
      if (ref instanceof PDFRef && !doc.context.lookup(ref)) annots.remove(i);
    }
    if (annots.size() === 0) pg.node.delete(PDFName.of('Annots'));
  }

  // Operator filing record (appended page).
  const rec = doc.addPage([612, 792]);
  let y = 740;
  const line = (t, font = f, size = 11) => {
    rec.drawText(t, { x: 54, y, size, font });
    y -= size + 8;
  };
  line('Filing Record – CDC Attachment A', fb, 14);
  y -= 4;
  for (const [k, v] of [
    ['Tail', d.tail || '—'],
    ['Flight date', d.date || '—'],
    ['Departure', d.depAirport || '—'],
    ['Arrival', d.arrAirport || '—'],
    ['Traveler', travelerOf(d)],
    ['Role', d.role || '—'],
    ['Attested by', d.printedName + (d.option === 'behalf' ? ' (authorized representative)' : ' (self)')],
    ['Truthfulness statement', d.affirm ? 'acknowledged (checkbox in web form)' : 'NOT acknowledged'],
    ['Signature date', d.signDate],
    ['Submitted (UTC)', submittedAt.toISOString()],
    ['Form', `CDC Attachment A fillable ${def.formNumber}, OMB ${def.omb} (sha256 ${def.templateSha256.slice(0, 12)}…)`],
  ]) {
    line(`${k}: ${v}`);
  }
  y -= 6;
  line('Retain at least 42 days per Attachment A operator disclosure requirement.', f, 9);
  line('Signed electronically by finger signature. Form fields flattened (not editable).', f, 9);

  // Rebuild into a clean document so orphaned form/structure objects (old AcroForm dict, tag refs to removed widgets) are not written.
  const out = await PDFDocument.create();
  for (const pg of await out.copyPages(doc, doc.getPageIndices())) {
    pg.node.delete(PDFName.of('StructParents'));
    out.addPage(pg);
  }
  out.setTitle(subjectFor(d));
  out.setProducer('Ready 4 Forms');
  out.setCreationDate(submittedAt);
  out.setModificationDate(submittedAt);
  return Buffer.from(await out.save());
}
