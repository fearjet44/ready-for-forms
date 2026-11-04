// Ported from AB-Jets/cdc-attestation src/validate.js. "Email to" is validated app-wide
// (src/mail/deliver.js validateRecipients) because every form shares it.
const TAIL = /^[A-Z0-9-]{2,8}$/;
const APT = /^[A-Z0-9]{3,4}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const ROLES = ['', 'PIC', 'SIC', 'Cabin', 'Passenger', 'Other'];

// CDC Attachment A fields: printedName, option (self|behalf), behalfOf, signDate, signature (+ affirm, web-form acknowledgement).
// Optional operator fields (filing record): tail, date (flight), depAirport, arrAirport, role. Role is per person, not per flight.
export function validate(b) {
  const e = [];
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  b = b && typeof b === 'object' ? b : {};
  const d = {
    tail: s(b.tail).toUpperCase(),
    date: s(b.date),
    depAirport: s(b.depAirport).toUpperCase(),
    arrAirport: s(b.arrAirport).toUpperCase(),
    role: s(b.role),
    printedName: s(b.printedName),
    option: s(b.option),
    behalfOf: s(b.behalfOf),
    signDate: s(b.signDate),
    affirm: b.affirm === true,
    signature: s(b.signature),
  };
  const okDate = (x) => DATE.test(x) && !isNaN(Date.parse(x));
  if (d.tail && !TAIL.test(d.tail)) e.push('tail');
  if (d.date && !okDate(d.date)) e.push('flight date');
  if (d.depAirport && !APT.test(d.depAirport)) e.push('departure airport');
  if (d.arrAirport && !APT.test(d.arrAirport)) e.push('arrival airport');
  if (!ROLES.includes(d.role)) e.push('role');
  if (d.printedName.length < 2 || d.printedName.length > 80) e.push('printed name');
  if (!['self', 'behalf'].includes(d.option)) e.push('check exactly one option');
  if (d.option === 'behalf' && (d.behalfOf.length < 2 || d.behalfOf.length > 60)) e.push('name of person attested for');
  if (d.option === 'self') d.behalfOf = '';
  if (!okDate(d.signDate)) e.push('signature date');
  if (!d.affirm) e.push('truthfulness acknowledgement');
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(d.signature) || d.signature.length > 600000) e.push('signature');
  return { ok: e.length === 0, errors: e, data: d };
}

export const travelerOf = (d) => (d.option === 'behalf' ? d.behalfOf : d.printedName);
export const hasFlight = (d) => Boolean(d.tail && d.date && d.depAirport);
export const subjectFor = (d) =>
  hasFlight(d) ? `CDC Attestation – ${d.tail} – ${d.date} – ${d.depAirport}` : `CDC Attestation – ${travelerOf(d)} – ${d.signDate}`;
const slug = (x) => x.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
export const fileNameFor = (d) =>
  hasFlight(d)
    ? `CDC-Attestation_${d.tail}_${d.date}_${d.depAirport}_${slug(travelerOf(d))}.pdf`
    : `CDC-Attestation_${slug(travelerOf(d))}_${d.signDate}.pdf`;
export const bodyFor = (d) =>
  `CDC Attachment A attestation for ${travelerOf(d)}, signed ${d.signDate} by ${d.printedName}` +
  (d.option === 'behalf' ? ' (authorized representative)' : '') +
  (d.tail ? `. Tail ${d.tail}` : '') +
  (d.date ? `, flight ${d.date}` : '') +
  (d.depAirport ? ` from ${d.depAirport}` : '') +
  '. Flattened PDF attached. This email is the record; retain at least 42 days.';
