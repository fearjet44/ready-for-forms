import generic from './generic.js';
import cdcAttachmentA from './cdc-attachment-a/index.js';

/**
 * Form handlers: { validate, buildPdf, message, record }. A form opts into custom behaviour with
 * "handler": "<name>" in its form.json; everything else uses the generic form.json-driven handler.
 */
const HANDLERS = { generic, 'cdc-attachment-a': cdcAttachmentA };

export function handlerFor(def) {
  const name = def.handler || 'generic';
  const h = HANDLERS[name];
  if (!h) throw new Error(`Unknown form handler "${name}" for ${def.id}`);
  return h;
}

export const HANDLER_NAMES = Object.keys(HANDLERS);
