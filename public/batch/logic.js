// Pure queue logic for the batch-signing page. No DOM, so the browser and the tests share it.

/** Where a new batch's signature box starts: the last page, over a typical signature line. */
export const DEFAULT_PLACEMENT = Object.freeze({ page: 0, anchor: 'end', x: 0.12, y: 0.78, w: 0.34, h: 0.07 });

/** Smallest box a finger can still grab. The server allows slightly smaller. */
export const MIN_BOX = 0.06;

/** A Date Signed field is one text line, so it may be much shorter than the signature box. */
export const MIN_DATE_W = 0.05;
export const MIN_DATE_H = 0.015;

const round4 = (n) => Math.round(n * 10_000) / 10_000;
const clamp01 = (n) => Math.min(1, Math.max(0, n));

function clampRect({ x, y, w, h }, minW, minH) {
  const width = round4(Math.min(Math.max(w, minW), 1));
  const height = round4(Math.min(Math.max(h, minH), 1));
  return {
    x: round4(Math.min(Math.max(x, 0), 1 - width)),
    y: round4(Math.min(Math.max(y, 0), 1 - height)),
    w: width,
    h: height,
  };
}

/** Keep a box on the page. Width and height never shrink below MIN_BOX or grow past the page. */
export function clampBox(box) {
  return clampRect(box, MIN_BOX, MIN_BOX);
}

const dateAnchorOf = (date) => (date?.page != null ? { page: date.page, anchor: date.anchor || 'start' } : {});

/**
 * Move the signature box by a fraction of the page, keeping its size. A separate Date Signed field
 * stays exactly where the signer put it.
 */
export function moveBox(box, dx, dy) {
  return { ...box, ...clampBox({ ...box, x: box.x + dx, y: box.y + dy }) };
}

/** Center the signature box on a tap, keeping its size (the Date Signed field stays put). */
export function placeBoxAt(box, fx, fy) {
  return { ...box, ...clampBox({ ...box, x: fx - box.w / 2, y: fy - box.h / 2 }) };
}

/** Resize from the top-left corner, which stays put. The pointer is the new bottom-right. */
export function resizeBox(box, right, bottom) {
  return {
    ...box,
    ...clampBox({
      x: box.x,
      y: box.y,
      w: Math.min(Math.max(right - box.x, MIN_BOX), 1 - box.x),
      h: Math.min(Math.max(bottom - box.y, MIN_BOX), 1 - box.y),
    }),
  };
}

/** Where a new Date Signed field starts: on the signature line, just right of the signature box. */
export function defaultDateBox(placement) {
  return {
    x: round4(Math.min(Math.max(placement.x + placement.w + 0.02, 0), 0.82)),
    y: round4(Math.min(Math.max(placement.y + placement.h - Math.max(0.025, Math.min(placement.h, 0.04)), 0), 0.96)),
    w: 0.2,
    h: round4(Math.max(0.025, Math.min(placement.h, 0.04))),
  };
}

/**
 * Give the placement its own Date Signed field (if it has none), on the page currently shown, so it
 * can be dragged onto a separate Date Signed line.
 */
export function detachDate(placement, pageIndex, pageCount) {
  if (placement.date) return placement;
  const sigPage = pageOf(placement, pageCount);
  const base = clampRect(defaultDateBox(placement), MIN_DATE_W, MIN_DATE_H);
  return { ...placement, date: pageIndex === sigPage ? base : { ...base, ...anchorFor(pageIndex, pageCount) } };
}

/** Drop the separate Date Signed field: the date is stamped beside the signature again. */
export function attachDate(placement) {
  if (!placement?.date) return placement;
  const { date: _date, ...rest } = placement;
  return rest;
}

/** Move only the Date Signed field by a fraction of the page. */
export function moveDateBox(placement, dx, dy) {
  if (!placement.date) return placement;
  const d = placement.date;
  return { ...placement, date: { ...clampRect({ ...d, x: d.x + dx, y: d.y + dy }, MIN_DATE_W, MIN_DATE_H), ...dateAnchorOf(d) } };
}

/** Resize only the Date Signed field from its top-left corner. */
export function resizeDateBox(placement, right, bottom) {
  if (!placement.date) return placement;
  const d = placement.date;
  const rect = clampRect(
    { x: d.x, y: d.y, w: Math.min(Math.max(right - d.x, MIN_DATE_W), 1 - d.x), h: Math.min(Math.max(bottom - d.y, MIN_DATE_H), 1 - d.y) },
    MIN_DATE_W,
    MIN_DATE_H,
  );
  return { ...placement, date: { ...rect, ...dateAnchorOf(d) } };
}

/** The last page counts from the end, so one placement fits letters of different lengths. */
export function anchorFor(pageIndex, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  const index = Math.min(Math.max(pageIndex, 0), last);
  return index === last ? { page: 0, anchor: 'end' } : { page: index, anchor: 'start' };
}

/** 0-based page a placement lands on. */
export function pageOf(placement, pageCount) {
  const last = Math.max(pageCount - 1, 0);
  return placement.anchor === 'end' ? Math.max(last - placement.page, 0) : Math.min(placement.page, last);
}

/** 0-based page the date box lands on (defaults to the signature page). */
export function datePageOf(placement, pageCount) {
  if (placement?.date?.page != null) {
    return pageOf({ page: placement.date.page, anchor: placement.date.anchor || 'start' }, pageCount);
  }
  return pageOf(placement, pageCount);
}

/**
 * The same box, retargeted at a page the signer tapped. A separate Date Signed field that rode along
 * on the signature's page is pinned to that page, so moving the signature never moves the date.
 */
export function placementOnPage(placement, pageIndex, pageCount) {
  const target = anchorFor(pageIndex, pageCount);
  if (!placement.date || placement.date.page != null) return { ...placement, ...target };
  const sigPage = pageOf(placement, pageCount);
  if (sigPage === pageOf(target, pageCount)) return { ...placement, ...target };
  return { ...placement, ...target, date: { ...placement.date, ...anchorFor(sigPage, pageCount) } };
}

/** Move only the date box onto `pageIndex` (preserving the signature page and coordinates). */
export function dateOnPage(placement, pageIndex, pageCount) {
  const target = anchorFor(pageIndex, pageCount);
  const baseDate = placement.date
    ? { x: placement.date.x, y: placement.date.y, w: placement.date.w, h: placement.date.h }
    : {
        x: round4(Math.min(Math.max(placement.x + placement.w + 0.02, 0), 0.82)),
        y: round4(placement.y),
        w: 0.2,
        h: round4(Math.max(0.025, Math.min(placement.h, 0.04))),
      };
  return { ...placement, date: { ...baseDate, ...target } };
}

const sameRect = (a, b) =>
  Boolean(a && b) &&
  ['x', 'y', 'w', 'h'].every((k) => a[k] === b[k]) &&
  (a.page ?? null) === (b.page ?? null) &&
  (a.anchor ?? null) === (b.anchor ?? null);

export const sameBox = (a, b) =>
  Boolean(a && b) &&
  ['page', 'anchor', 'x', 'y', 'w', 'h'].every((k) => a[k] === b[k]) &&
  (a.date == null && b.date == null ? true : sameRect(a.date, b.date));

/** "7 of 23" — position in the queue, counting from 1. */
export const progressText = (index, total) => `${index + 1} of ${total}`;

/** The document after `index`, or -1 at the end of the queue. */
export function nextIndex(documents, index) {
  return index + 1 < documents.length ? index + 1 : -1;
}

export function prevIndex(index) {
  return index > 0 ? index - 1 : -1;
}

/** A document waiting on co-signers: the primary signer has signed and sent it on. */
export const isRouting = (doc) => doc?.status !== 'signed' && doc?.routingStatus === 'in_progress';

/** The primary signer has signed, and can still add co-signers or finish the document. */
export const isHeld = (doc) => doc?.status !== 'signed' && doc?.routingStatus === 'held';

/** True once the primary signer has nothing left to do on the document. */
export const isDocDone = (doc) => doc?.status === 'signed' || doc?.status === 'skipped' || isRouting(doc);

/** True when the signer has finished the current document and can leave the queue via Done. */
export function showDoneButton(documents, index) {
  const current = Array.isArray(documents) ? documents[index] : null;
  if (!current || !(current.status === 'signed' || isRouting(current))) return false;
  return nextIndex(documents, index) < 0 || documents.every(isDocDone);
}

/**
 * A file the page can tell is not a PDF before uploading it. Anything else goes to the server,
 * which decides from the bytes. Returns the message to show, or '' when the file should be sent.
 */
export function obviousNonPdf(file) {
  const name = String(file?.name || '');
  const type = String(file?.type || '');
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return '';
  if (/\.(docx?|rtf|odt|pages)$/i.test(name) || /wordprocessingml|msword|rtf|opendocument/i.test(type)) {
    return `"${name}" is a Word or other document file, not a PDF. Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.`;
  }
  if (name || type) return `"${name || 'This file'}" is not a PDF. Export it to PDF first (in Word: File > Save As > PDF), then upload the PDF.`;
  return '';
}

export const NEW_SIGNATURE_VALUE = '__new__';
export const CURRENT_SIGNATURE_VALUE = '__current__';

const labelKey = (label) => String(label || '').trim().toLowerCase();

function formatSignerDate(signer) {
  const raw = String(signer?.createdAt || signer?.updatedAt || '').trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(raw);
  return m ? m[1] : '';
}

function deduplicateStep2Options(entries) {
  const newKey = labelKey('<New Signature>');
  const baseCounts = new Map();
  for (const e of entries) {
    if (e.isNew) continue;
    const k = labelKey(e.label);
    baseCounts.set(k, (baseCounts.get(k) || 0) + 1);
  }
  for (const e of entries) {
    if (e.isNew || e.isCurrent) continue;
    const k = labelKey(e.label);
    if ((baseCounts.get(k) || 0) > 1 || k === newKey) {
      if (e.date) e.label = `${e.label} (${e.date})`;
    }
  }
  const datedCounts = new Map();
  for (const e of entries) {
    if (e.isNew) continue;
    const k = labelKey(e.label);
    datedCounts.set(k, (datedCounts.get(k) || 0) + 1);
  }
  for (const e of entries) {
    if (e.isNew) continue;
    const k = labelKey(e.label);
    if (((datedCounts.get(k) || 0) > 1 || k === newKey) && e.id != null) {
      e.label = `${e.label} (#${e.id})`;
    }
  }
  const claimed = new Set([newKey]);
  for (const e of entries) {
    if (e.isNew) continue;
    if (claimed.has(labelKey(e.label))) {
      let n = 2;
      while (claimed.has(labelKey(`${e.label} (${n})`))) n += 1;
      e.label = `${e.label} (${n})`;
    }
    claimed.add(labelKey(e.label));
  }
  return entries.map(({ value, label }) => ({ value, label }));
}

/**
 * Compute the Batch Step 2 signature status text and style flag (`ok`) for the active picker mode.
 */
export function step2SignatureStatus({ mode, batch, selectedProfile = null, isDefaultAuto = false } = {}) {
  if (mode === 'new') {
    return {
      text: batch?.completedAt ? 'No signature yet.' : 'Draw or upload a new signature.',
      ok: false,
    };
  }
  if (batch?.hasSignature) {
    if (mode === 'saved') {
      return {
        text:
          isDefaultAuto || selectedProfile?.isDefault
            ? `Using ${batch.signerName}'s default saved signature for this batch.`
            : `Using ${batch.signerName}'s saved signature for this batch.`,
        ok: true,
      };
    }
    return { text: `Using ${batch.signerName}'s signature for this batch.`, ok: true };
  }
  return { text: 'No signature yet.', ok: false };
}

/**
 * Whether Batch Step 2's primary action ("Place and sign" / "Continue signing") may proceed.
 * Blocks proceeding while `<New Signature>` is selected, even if an earlier signature is still
 * attached on the server (#93).
 */
export function canStartBatchSigning({ batch, documents = [], signatureMode = null } = {}) {
  if (!batch || batch.completedAt) return false;
  if (!Array.isArray(documents) || documents.length === 0) return false;
  if (!batch.hasSignature) return false;
  if (signatureMode === 'new') return false;
  return true;
}

/**
 * Format YYYY-MM-DD for the Batch queue date preview, matching the batch's stored IANA time zone.
 * Falls back to the browser's local calendar date if `timeZone` is missing or invalid.
 */
export function formatBatchDatePreview(date = new Date(), timeZone = null) {
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: String(timeZone),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(date);
    } catch {
      // Fall back to browser local date below.
    }
  }
  return date.toLocaleDateString('en-CA');
}

/**
 * Concise Batch setup hint showing the active signed-date time zone, calling out when a UTC batch
 * differs from the current browser's local time zone (#94).
 */
export function formatBatchTimeZoneHint(batchTimeZone, browserTimeZone = null) {
  const tz = typeof batchTimeZone === 'string' ? batchTimeZone.trim() : '';
  if (!tz) return '';
  const browser = typeof browserTimeZone === 'string' ? browserTimeZone.trim() : '';
  if (tz === 'UTC' && browser && browser !== 'UTC') {
    return `Signed date time zone: ${tz}. (Differs from this browser's ${browser} — set a workspace default in Org Configure or pass timezone via API.)`;
  }
  return `Signed date time zone: ${tz}.`;
}

/**
 * Resolve Batch Step 2 signature picker options, initial selection, panel mode, and whether
 * the user's saved default signature should be auto-applied with zero extra clicks.
 */
export function resolveStep2SignatureSelection({ batch, savedSigners = [], defaultSignerId = null } = {}) {
  const saved = Array.isArray(savedSigners) ? savedSigners.filter((s) => s && s.hasSignature !== false) : [];
  const savedEntries = saved.map((s) => {
    const isDef = Boolean(s.isDefault || (defaultSignerId != null && Number(s.id) === Number(defaultSignerId)));
    return {
      value: String(s.id),
      label: isDef ? `${s.name} (Default)` : s.name,
      id: s.id,
      date: formatSignerDate(s),
    };
  });
  const newEntry = { value: NEW_SIGNATURE_VALUE, label: '<New Signature>', isNew: true };

  if (batch?.hasSignature) {
    const matched = batch.signerProfileId != null && saved.some((s) => Number(s.id) === Number(batch.signerProfileId));
    if (matched) {
      return {
        selectedValue: String(batch.signerProfileId),
        mode: 'saved',
        autoApplyProfileId: null,
        options: deduplicateStep2Options([...savedEntries, newEntry]),
      };
    }
    const currentLabel = batch.signerName ? `${batch.signerName} (Current batch)` : 'Current batch signature';
    return {
      selectedValue: CURRENT_SIGNATURE_VALUE,
      mode: 'current',
      autoApplyProfileId: null,
      options: deduplicateStep2Options([
        { value: CURRENT_SIGNATURE_VALUE, label: currentLabel, isCurrent: true },
        ...savedEntries,
        newEntry,
      ]),
    };
  }

  const defaultProfile =
    saved.find((s) => (defaultSignerId != null && Number(s.id) === Number(defaultSignerId)) || s.isDefault) || null;
  if (defaultProfile && !batch?.completedAt) {
    return {
      selectedValue: String(defaultProfile.id),
      mode: 'saved',
      autoApplyProfileId: defaultProfile.id,
      options: deduplicateStep2Options([...savedEntries, newEntry]),
    };
  }

  return {
    selectedValue: NEW_SIGNATURE_VALUE,
    mode: 'new',
    autoApplyProfileId: null,
    options: deduplicateStep2Options([...savedEntries, newEntry]),
  };
}

/**
 * Dynamic intro hint text for `/batch/` reflecting whether PAdES PDF certification is enabled.
 */
export function formatBatchIntroHint({ pdfSigningEnabled = false } = {}) {
  const lead =
    'Upload a stack of PDFs, stamp each one with your signature image, date, and an optional sequential serial number, and download the signed set as one ZIP. ';
  if (pdfSigningEnabled) {
    return {
      beforeForms: `${lead}Each signed PDF is sealed with an embedded PAdES certifying signature, and PIN verification, intent, signer, and file hashes are logged in the audit trail (without appending a separate Signature Certificate page — for records requiring a Signature Certificate page, use a signed form on the `,
      afterForms: ' page). Export from Word to PDF first — .docx files are not accepted.',
    };
  }
  return {
    beforeForms: `${lead}PIN verification, intent, signer, and file hashes are logged in the audit trail (without appending a Signature Certificate page — for records requiring a Signature Certificate page, use a signed form on the `,
    afterForms: ' page). Export from Word to PDF first — .docx files are not accepted.',
  };
}

/**
 * Dynamic Batch Step 2 hint reflecting whether serials and PAdES PDF certification are enabled for this batch.
 */
export function formatBatchStep2Hint({ serialEnabled = true, pdfSigningEnabled = false } = {}) {
  const stamp = serialEnabled ? 'signature image, date, and sequential serial' : 'signature image and date';
  if (pdfSigningEnabled) {
    return {
      beforeForms: `Choose a saved signature or create a new one for the whole batch. Each PDF is stamped with the ${stamp} and sealed with an embedded PAdES certifying signature. Your PIN check, intent, signer, and file SHA-256 are recorded in the audit log (no separate Signature Certificate page is appended — for records that need a Signature Certificate page, use a signed form on the `,
      afterForms: ' page).',
    };
  }
  return {
    beforeForms: `Choose a saved signature or create a new one for the whole batch. Each PDF is stamped with the ${stamp}, and your PIN check, intent, signer, and file SHA-256 are recorded in the audit log. It does not append a Signature Certificate page — for records that need a Signature Certificate page, use a signed form on the `,
    afterForms: ' page.',
  };
}

// ---------- Co-signers (sequential routing to external signers) ----------

export const MAX_COSIGNERS = 5;
const EMAIL_RE = /^[^\s@,;<>"]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** A new co-signer with a signature box and a Date Signed field on the page currently shown. */
export function newCosigner(pageIndex, pageCount, index = 0) {
  const y = round4(Math.min(0.55 + index * 0.1, 0.85));
  const placement = { ...anchorFor(pageIndex, pageCount), x: 0.12, y, w: 0.34, h: 0.07 };
  return {
    name: '',
    email: '',
    requireEmailCode: false,
    placement: { ...placement, date: clampRect(defaultDateBox(placement), MIN_DATE_W, MIN_DATE_H) },
  };
}

/** Move a co-signer's signature and Date Signed fields together onto `pageIndex`. */
export function cosignerOnPage(cosigner, pageIndex, pageCount) {
  const { placement } = cosigner;
  const date = placement.date ? { x: placement.date.x, y: placement.date.y, w: placement.date.w, h: placement.date.h } : null;
  return { ...cosigner, placement: { ...placement, ...anchorFor(pageIndex, pageCount), ...(date ? { date } : {}) } };
}

/** Check co-signer details before saving or sending. Returns the trimmed list and readable problems. */
export function validateCosigners(list) {
  const problems = [];
  const value = [];
  const seen = new Set();
  if (!Array.isArray(list)) return { ok: false, problems: ['Co-signers must be a list.'], value };
  if (list.length > MAX_COSIGNERS) problems.push(`Add at most ${MAX_COSIGNERS} co-signers.`);
  list.forEach((c, i) => {
    const label = `Co-signer ${i + 1}`;
    const name = String(c?.name ?? '').trim();
    const email = String(c?.email ?? '').trim();
    if (name.length < 2) problems.push(`${label}: enter their full name.`);
    if (!EMAIL_RE.test(email) || email.length > 254) problems.push(`${label}: enter a valid email address.`);
    else if (seen.has(email.toLowerCase())) problems.push(`${label}: ${email} is already a co-signer.`);
    seen.add(email.toLowerCase());
    if (!c?.placement) problems.push(`${label}: place their signature field.`);
    value.push({ name, email, requireEmailCode: Boolean(c?.requireEmailCode), placement: c?.placement || null });
  });
  return { ok: problems.length === 0, problems, value };
}

const SIGNER_STATUS = {
  waiting: ['Waiting', ''],
  pending: ['Link sent', 'amber'],
  signed: ['Signed', 'green'],
  revoked: ['Link revoked', 'red'],
  expired: ['Link expired', 'red'],
  cancelled: ['Cancelled', ''],
};

export const signerStatusLabel = (status) => SIGNER_STATUS[status]?.[0] || 'Unknown';
export const signerStatusPill = (status) => SIGNER_STATUS[status]?.[1] || '';

/** Short status line for a document in the batch list or queue badge. */
export function documentStatusText(doc) {
  if (!doc) return '';
  if (isRouting(doc)) return doc.awaitingSigner ? `Awaiting ${doc.awaitingSigner}` : 'Awaiting co-signer';
  if (isHeld(doc)) return 'Signed — send or finish';
  if (doc.status === 'signed') return doc.serial || 'Signed';
  if (doc.status === 'skipped') return 'Skipped';
  return '';
}
