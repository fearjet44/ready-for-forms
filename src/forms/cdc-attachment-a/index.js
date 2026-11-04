import { validate, subjectFor, fileNameFor, bodyFor } from './validate.js';
import { buildPdf } from './pdf.js';

/**
 * Form handler for CDC Attachment A. Keeps the cdc-attestation privacy posture: the stored
 * submission row carries no names or form values (the emailed PDF is the record).
 */
export default {
  validate: (_form, values) => validate(values),
  buildPdf: (form, data, submittedAt) => buildPdf(form, data, submittedAt),
  message: (_form, data) => ({ subject: subjectFor(data), text: bodyFor(data), filename: fileNameFor(data) }),
  record: (_form, data) => ({ tail: data.tail || null, data: {} }),
};
