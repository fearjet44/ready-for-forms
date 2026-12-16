import { PDFDocument } from 'pdf-lib';
import { decodePngDataUrl } from '../forms/values.js';

export const MAX_SIGNATURE_BYTES = 400_000;

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, expose: true, ...extra });

/**
 * Decode and validate a base64 PNG signature data URL using pdf-lib.
 */
export async function validateSignaturePngDataUrl(dataUrl) {
  const png = decodePngDataUrl(dataUrl);
  if (!png) throw httpError(400, 'signature must be a PNG data URL', { code: 'invalid_signature' });
  if (png.length > MAX_SIGNATURE_BYTES) throw httpError(413, 'signature image is too large', { code: 'signature_too_large' });
  try {
    await (await PDFDocument.create()).embedPng(png);
  } catch {
    throw httpError(400, 'signature is not a readable PNG', { code: 'invalid_signature' });
  }
  return png;
}
