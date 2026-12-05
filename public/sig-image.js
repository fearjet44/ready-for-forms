export const SIGNATURE_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif';
export const MAX_SIG_WIDTH = 900;
export const MAX_SIG_HEIGHT = 320;
export const MAX_SIG_PNG_BYTES = 380_000;

const SUPPORTED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const SUPPORTED_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

/** True when `file` has a supported raster image MIME type or file extension. */
export function isSupportedSignatureFile(file) {
  if (!file) return false;
  const type = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  return SUPPORTED_TYPES.has(type) || SUPPORTED_EXT_RE.test(name);
}

/** Proportionally scale `(width, height)` inside `(maxW, maxH)` without upscaling. */
export function fitSignatureSize(width, height, maxW = MAX_SIG_WIDTH, maxH = MAX_SIG_HEIGHT) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  const scale = Math.min(1, maxW / w, maxH / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Exact decoded byte size of a base64 data URL. */
export function dataUrlByteLength(dataUrl) {
  const idx = String(dataUrl || '').indexOf(',');
  if (idx === -1) return 0;
  const b64 = String(dataUrl).slice(idx + 1).replace(/\s+/g, '');
  if (!b64) return 0;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** Draw an Image centered and aspect-ratio fitted inside `(boxW, boxH)` with 6px padding. */
export function drawFittedImage(ctx, img, boxW, boxH) {
  const pad = 6;
  const availW = Math.max(1, boxW - pad * 2);
  const availH = Math.max(1, boxH - pad * 2);
  const iw = img.naturalWidth || img.width || 1;
  const ih = img.naturalHeight || img.height || 1;
  const scale = Math.min(availW / iw, availH / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  ctx.drawImage(img, (boxW - dw) / 2, (boxH - dh) / 2, dw, dh);
}

/** Load an image file from disk and normalize it to a transparent-preserving PNG data URL. */
export async function imageFileToSignaturePng(file) {
  if (!isSupportedSignatureFile(file)) {
    throw new Error('Choose a PNG, JPEG, WebP, or GIF signature image.');
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that image file.'));
      el.src = objectUrl;
    });
    const base = fitSignatureSize(img.naturalWidth || img.width, img.naturalHeight || img.height);
    if (!base) throw new Error('Signature image has invalid dimensions.');

    let { width, height } = base;
    for (let pass = 0; pass < 4; pass++) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const dataUrl = canvas.toDataURL('image/png');
      if (dataUrlByteLength(dataUrl) <= MAX_SIG_PNG_BYTES) return dataUrl;
      width = Math.max(1, Math.round(width * 0.75));
      height = Math.max(1, Math.round(height * 0.75));
    }
    throw new Error('Signature image is still too large after resizing; choose a smaller image.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
