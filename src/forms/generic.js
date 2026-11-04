import { interpolate, normalizeValues, safeFilename } from './values.js';
import { fillPdf } from '../pdf/fill.js';

/** Default handler: form.json-driven validation, fill, and email/filename templates. */
export default {
  validate(form, values) {
    try {
      return { ok: true, errors: [], data: normalizeValues(form.def, values) };
    } catch (err) {
      if (!err.errors) throw err;
      return { ok: false, errors: err.errors, data: null };
    }
  },
  async buildPdf(form, data, submittedAt) {
    return Buffer.from((await fillPdf(form, data, { now: submittedAt })).bytes);
  },
  message(form, data) {
    const { def } = form;
    return {
      subject: interpolate(def.email?.subject || def.title, data),
      text: interpolate(def.email?.body || `Attached: ${def.title}`, data),
      filename: safeFilename(interpolate(def.email?.filename || def.id, data)),
    };
  },
  record(form, data) {
    const stored = { ...data };
    for (const f of form.def.fields) if (f.widget === 'signature' && stored[f.name]) stored[f.name] = { signed: true };
    return { tail: data.tail || data.tail_number || null, data: stored };
  },
};
