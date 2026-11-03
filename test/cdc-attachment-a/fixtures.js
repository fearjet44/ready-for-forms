// Ported from AB-Jets/cdc-attestation test/fixtures.js. Fake people only.
import { PDFDocument } from 'pdf-lib';
import { loadRegistry } from '../../src/forms/registry.js';
import { parseEmails } from '../../src/mail/deliver.js';
import { validate } from '../../src/forms/cdc-attachment-a/validate.js';

// 1x1 black PNG
export const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
export const sample = () => ({ accessCode: 'test-code', to: 'ops@example.com', tail: 'n999zz', date: '2026-11-02', depAirport: 'eggw', arrAirport: 'KTEB', role: 'PIC',
  printedName: 'Test Pilot', option: 'self', behalfOf: '', signDate: '2026-11-02', affirm: true, signature: SIG });

export const registry = loadRegistry(new URL('../../forms/', import.meta.url).pathname);
export const form = registry.get('cdc-attachment-a');

/** Flat cdc-attestation body -> Ready 4 Forms submit body ({ accessCode, unlockToken, to, values }). */
export function toBody(flat) {
  const { accessCode, unlockToken, to, ...values } = flat;
  return { accessCode, unlockToken, to, values };
}

/** Delivery message for a flat sample, as the submit flow builds it. */
export function messageFor(flat) {
  const v = validate(flat);
  if (!v.ok) throw new Error(v.errors.join());
  return { ...form.handler.message(form, v.data), to: parseEmails(flat.to) };
}

export { PDFDocument };
