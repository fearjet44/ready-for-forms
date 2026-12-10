import { GLOBAL_SCOPE, isDocumentScope } from '../storage/serials.js';
import { OPEN_SUBMISSION_STATUSES } from '../storage/repository.js';
import { evaluateFormFormulas } from './formulas.js';

export const TECH_LOG_FORM_ID = 'tech-log-form1';
export const LINKED_RELEASE_FORM_ID = 'aircraft-release';

const LEG_COUNT = 8;
const SIGNED_STATUSES = new Set(['submitted', 'emailed']);
const isDiscardedDraft = (sub) => sub.status === 'void' && sub.serial == null && sub.signedAt == null;
const INPUT_ROWS = [
  'date',
  'duty_stop',
  'duty_start',
  'regulation',
  'pic',
  'sic',
  'pf',
  'pax_count',
  'cargo_only',
  'origin',
  'destination',
  'block_in',
  'block_out',
  'hobbs_in',
  'hobbs_out',
  'fuel_used',
  'fuel_remaining',
  'takeoffs_day',
  'takeoffs_night',
  'landings_day',
  'landings_night',
  'night_hours',
  'ifr_hours',
  'approach_type',
  'togw',
  'matogw',
  'computed_cg',
  'cg_fwd',
  'cg_aft',
];

const fail = (status, message, code) => Object.assign(new Error(message), { status, code, expose: true });

const hasNonEmpty = (v) => v !== undefined && v !== null && v !== false && String(v).trim() !== '';
const strOrNull = (v) => (v !== undefined && v !== null && String(v).trim() !== '' ? String(v).trim() : null);

function getFormDef(registry, id) {
  if (!registry) return null;
  try {
    return registry.get(id)?.def || null;
  } catch {
    return null;
  }
}

function effectiveData(sub, formDef) {
  const raw = sub?.data && typeof sub.data === 'object' ? sub.data : {};
  if (!formDef) return raw;
  return { ...evaluateFormFormulas(formDef, raw), ...raw };
}

function compareDesc(a, b) {
  const ta = a.signedAt || a.createdAt || '';
  const tb = b.signedAt || b.createdAt || '';
  if (tb !== ta) return tb.localeCompare(ta);
  return Number(b.id) - Number(a.id);
}

async function listAllSubmissions(repo, filter) {
  const rows = [];
  let offset = 0;
  while (true) {
    const chunk = await repo.listSubmissions({ ...filter, limit: 500, offset });
    rows.push(...chunk);
    if (chunk.length < 500) break;
    offset += 500;
  }
  return rows;
}

function carryForwardValuesFrom(formDef, data) {
  const fieldsMap = formDef?.carryForward?.fields || {};
  const values = {};
  for (const [targetField, sourceField] of Object.entries(fieldsMap)) {
    const v = data[sourceField];
    if (hasNonEmpty(v)) values[targetField] = String(v).trim();
  }
  return values;
}

/**
 * Resolve carried-forward header fields (e.g. To Date hours, landings, APU) from
 * the latest signed non-void submission of `form` for `tail`.
 */
export async function resolveCarryForward({ form, tail, repo }) {
  if (!form?.def?.carryForward) {
    throw fail(400, `${form?.def?.id || 'Form'} does not define carryForward fields`, 'carry_forward_unsupported');
  }
  const cleanTail = String(tail ?? '').trim().toUpperCase();
  if (!cleanTail) {
    throw fail(400, 'tail query parameter is required', 'tail_required');
  }
  if (!repo) {
    throw fail(503, 'Carry-forward requires a database', 'no_database');
  }

  const prev = await repo.getLatestSignedSubmission({ formId: form.def.id, tail: cleanTail });
  if (!prev) {
    return {
      formId: form.def.id,
      tail: cleanTail,
      found: false,
      source: null,
      values: {},
    };
  }

  const merged = effectiveData(prev, form.def);
  const values = carryForwardValuesFrom(form.def, merged);
  return {
    formId: form.def.id,
    tail: cleanTail,
    found: true,
    source: {
      submissionId: prev.id,
      serial: prev.serial,
      signedAt: prev.signedAt,
      signerName: prev.signerName,
    },
    values,
  };
}

/** Extract populated flight legs (1..8) from normalized/stored Form 1 data. */
export function extractTechLogLegs(data = {}) {
  const legs = [];
  for (let leg = 1; leg <= LEG_COUNT; leg++) {
    const get = (row) => data[`leg${leg}_${row}`];
    const hasInput = INPUT_ROWS.some((row) => {
      const v = get(row);
      return row === 'cargo_only' ? v === true : hasNonEmpty(v);
    });
    if (!hasInput) continue;

    legs.push({
      leg,
      date: strOrNull(get('date')),
      dutyStart: strOrNull(get('duty_start')),
      dutyStop: strOrNull(get('duty_stop')),
      dutyTotal: strOrNull(get('duty_total')),
      regulation: strOrNull(get('regulation')),
      pic: strOrNull(get('pic')),
      sic: strOrNull(get('sic')),
      pf: strOrNull(get('pf')),
      paxCount: strOrNull(get('pax_count')),
      cargoOnly: get('cargo_only') === true,
      origin: strOrNull(get('origin')),
      destination: strOrNull(get('destination')),
      blockOut: strOrNull(get('block_out')),
      blockIn: strOrNull(get('block_in')),
      blockTotal: strOrNull(get('block_total')),
      hobbsOut: strOrNull(get('hobbs_out')),
      hobbsIn: strOrNull(get('hobbs_in')),
      flightTotal: strOrNull(get('flight_total')),
      fuelUsed: strOrNull(get('fuel_used')),
      fuelRemaining: strOrNull(get('fuel_remaining')),
      takeoffsDay: strOrNull(get('takeoffs_day')),
      takeoffsNight: strOrNull(get('takeoffs_night')),
      landingsDay: strOrNull(get('landings_day')),
      landingsNight: strOrNull(get('landings_night')),
      nightHours: strOrNull(get('night_hours')),
      ifrHours: strOrNull(get('ifr_hours')),
      approachType: strOrNull(get('approach_type')),
      togw: strOrNull(get('togw')),
      matogw: strOrNull(get('matogw')),
      computedCg: strOrNull(get('computed_cg')),
      cgFwd: strOrNull(get('cg_fwd')),
      cgAft: strOrNull(get('cg_aft')),
    });
  }
  return legs;
}

/** Build structured page detail for logbook history and CSV-ready inspection. */
export function extractTechLogPage(sub, formDef, linkedRelease = null) {
  const data = effectiveData(sub, formDef);
  const legs = extractTechLogLegs(data);
  return {
    id: sub.id,
    formId: sub.formId,
    tail: sub.tail ? sub.tail.toUpperCase() : null,
    serial: sub.serial,
    serialStatus: sub.serialStatus,
    status: sub.status,
    signerName: sub.signerName,
    signedAt: sub.signedAt,
    createdAt: sub.createdAt,
    updatedAt: sub.updatedAt,
    hasPdf: sub.hasPdf,
    pdfSha256: sub.pdfSha256,
    voidReason: sub.voidReason || sub.serialVoidReason || null,
    voidedAt: sub.voidedAt || sub.serialVoidedAt || null,
    totals: {
      airframeHoursToDate: strOrNull(data.airframe_hours_to_date),
      airframeHoursThisPage: strOrNull(data.airframe_hours_this_page),
      airframeHoursTotal: strOrNull(data.airframe_hours_total),
      aircraftLandingsToDate: strOrNull(data.aircraft_landings_to_date),
      aircraftLandingsThisPage: strOrNull(data.aircraft_landings_this_page),
      aircraftLandingsTotal: strOrNull(data.aircraft_landings_total),
      apuToDate: strOrNull(data.apu_to_date),
      apuThisPage: strOrNull(data.apu_this_page),
      apuTotal: strOrNull(data.apu_total),
      picHolds: strOrNull(data.pic_holds),
      sicHolds: strOrNull(data.sic_holds),
    },
    vor: {
      dateOfCheck: strOrNull(data.vor_date_of_check),
      place: strOrNull(data.vor_place),
      checkType: strOrNull(data.vor_check_type),
      brgError1: strOrNull(data.vor_brg_error_1),
      brgError2: strOrNull(data.vor_brg_error_2),
      newDueDate: strOrNull(data.vor_new_due_date),
      dueDate: strOrNull(data.vor_due_date),
    },
    remarks: strOrNull(data.remarks),
    enteredBy: strOrNull(data.entered_by),
    returnDate: strOrNull(data.return_date),
    legCount: legs.length,
    legs,
    linkedRelease: linkedRelease
      ? {
          id: linkedRelease.id,
          formId: linkedRelease.formId,
          status: linkedRelease.status,
          serial: linkedRelease.serial,
          serialStatus: linkedRelease.serialStatus,
          signerName: linkedRelease.signerName,
          signedAt: linkedRelease.signedAt,
          hasPdf: linkedRelease.hasPdf,
        }
      : null,
  };
}

function buildTailSummary(tail, submissions, formDef) {
  const signed = [];
  let openDraftCount = 0;
  let voidCount = 0;
  let totalLegs = 0;

  for (const sub of submissions) {
    if (isDiscardedDraft(sub)) continue;
    if (sub.status === 'void') {
      voidCount += 1;
    } else if (OPEN_SUBMISSION_STATUSES.includes(sub.status)) {
      openDraftCount += 1;
    } else if (SIGNED_STATUSES.has(sub.status)) {
      signed.push(sub);
      const data = effectiveData(sub, formDef);
      totalLegs += extractTechLogLegs(data).length;
    }
  }

  signed.sort(compareDesc);
  const latest = signed[0] || null;
  const latestData = latest ? effectiveData(latest, formDef) : {};
  const carryForward = latest ? carryForwardValuesFrom(formDef, latestData) : {};

  return {
    tail,
    pageCount: signed.length,
    openDraftCount,
    voidCount,
    totalLegs,
    latestSubmissionId: latest?.id ?? null,
    latestSerial: latest?.serial ?? null,
    latestSignedAt: latest?.signedAt ?? latest?.createdAt ?? null,
    airframeHoursTotal: strOrNull(latestData.airframe_hours_total),
    aircraftLandingsTotal: strOrNull(latestData.aircraft_landings_total),
    apuTotal: strOrNull(latestData.apu_total),
    vorDueDate: strOrNull(latestData.vor_due_date) || strOrNull(latestData.vor_new_due_date),
    carryForward,
  };
}

/** Summarize every aircraft tail appearing in Tech Log submissions or per-tail serial scopes. */
export async function listTechLogTails({ repo, registry = null }) {
  if (!repo) throw fail(503, 'Logbook history requires a database', 'no_database');
  const formDef = getFormDef(registry, TECH_LOG_FORM_ID);
  const [subs, scopes] = await Promise.all([
    listAllSubmissions(repo, { formId: TECH_LOG_FORM_ID }),
    repo.listSerialScopes(),
  ]);

  const byTail = new Map();
  for (const sc of scopes) {
    const name = String(sc.scope || '').trim();
    if (!name || name.toLowerCase() === GLOBAL_SCOPE || isDocumentScope(name)) continue;
    if (sc.formId) {
      if (sc.formId !== TECH_LOG_FORM_ID) continue;
      const lk = String(sc.lineKey || '').trim();
      if (!lk || lk.toLowerCase() === 'default') continue;
      const upper = lk.toUpperCase();
      if (!byTail.has(upper)) byTail.set(upper, []);
      continue;
    }
    const upper = name.toUpperCase();
    if (!byTail.has(upper)) byTail.set(upper, []);
  }
  for (const sub of subs) {
    const rawTail = String(sub.tail || '').trim();
    if (!rawTail || rawTail.toLowerCase() === GLOBAL_SCOPE || isDocumentScope(rawTail)) continue;
    const upper = rawTail.toUpperCase();
    if (!byTail.has(upper)) byTail.set(upper, []);
    byTail.get(upper).push(sub);
  }

  return [...byTail.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((tail) => buildTailSummary(tail, byTail.get(tail), formDef));
}

function indexReleasesByParent(releases) {
  const byParent = new Map();
  for (const rel of releases) {
    if (rel.parentSubmissionId == null) continue;
    const existing = byParent.get(rel.parentSubmissionId);
    // Prefer an active (non-void) release if one exists
    if (!existing || (existing.status === 'void' && rel.status !== 'void')) {
      byParent.set(rel.parentSubmissionId, rel);
    }
  }
  return byParent;
}

/**
 * Full chronological logbook history for one aircraft tail, with current KPI summary,
 * leg breakdowns, linked Aircraft Release statuses, and date/status/void filters.
 */
export async function getTailLogbookHistory({
  repo,
  registry = null,
  tail,
  status = null,
  from = null,
  to = null,
  includeVoid = false,
  order = 'desc',
  limit = 50,
  offset = 0,
}) {
  if (!repo) throw fail(503, 'Logbook history requires a database', 'no_database');
  const cleanTail = String(tail ?? '').trim().toUpperCase();
  if (!cleanTail) throw fail(400, 'tail is required', 'tail_required');

  const formDef = getFormDef(registry, TECH_LOG_FORM_ID);
  const [allForTail, releasesForTail] = await Promise.all([
    listAllSubmissions(repo, { formId: TECH_LOG_FORM_ID, tail: cleanTail }),
    listAllSubmissions(repo, { formId: LINKED_RELEASE_FORM_ID, tail: cleanTail }),
  ]);

  const releaseByParent = indexReleasesByParent(releasesForTail);
  const summary = buildTailSummary(cleanTail, allForTail, formDef);

  const showVoid = Boolean(includeVoid) || status === 'void';
  const filtered = allForTail.filter((sub) => {
    if (isDiscardedDraft(sub)) return false;
    if (status && sub.status !== status) return false;
    if (!showVoid && sub.status === 'void') return false;
    const refTs = sub.signedAt || sub.createdAt;
    if (from && (!refTs || refTs < from)) return false;
    if (to && (!refTs || refTs > to)) return false;
    return true;
  });

  const dir = String(order || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc';
  filtered.sort((a, b) => (dir === 'asc' ? compareDesc(b, a) : compareDesc(a, b)));

  const safeLimit = Math.min(Math.max(1, Number(limit) || 50), 200);
  const safeOffset = Math.max(0, Number(offset) || 0);
  const slice = filtered.slice(safeOffset, safeOffset + safeLimit);

  return {
    tail: cleanTail,
    summary,
    totalMatching: filtered.length,
    pages: slice.map((sub) => extractTechLogPage(sub, formDef, releaseByParent.get(sub.id) || null)),
  };
}

/**
 * List Tech Log pages across one tail or the entire fleet for CSV export.
 * Defaults to signed pages (submitted / emailed) sorted oldest-first.
 */
export async function listTechLogPagesForExport({
  repo,
  registry = null,
  tail = null,
  status = null,
  from = null,
  to = null,
  includeVoid = false,
  includeDrafts = false,
  order = 'asc',
}) {
  if (!repo) throw fail(503, 'Tech Log export requires a database', 'no_database');
  const cleanTail = String(tail ?? '').trim().toUpperCase() || null;
  const formDef = getFormDef(registry, TECH_LOG_FORM_ID);
  const tailFilter = cleanTail ? { tail: cleanTail } : {};

  const [submissions, releases] = await Promise.all([
    listAllSubmissions(repo, { formId: TECH_LOG_FORM_ID, ...tailFilter }),
    listAllSubmissions(repo, { formId: LINKED_RELEASE_FORM_ID, ...tailFilter }),
  ]);

  const releaseByParent = indexReleasesByParent(releases);

  const filtered = submissions.filter((sub) => {
    if (isDiscardedDraft(sub)) return false;
    if (status) {
      if (sub.status !== status) return false;
    } else {
      const keepSigned = SIGNED_STATUSES.has(sub.status);
      const keepVoid = Boolean(includeVoid) && sub.status === 'void';
      const keepDraft = Boolean(includeDrafts) && OPEN_SUBMISSION_STATUSES.includes(sub.status);
      if (!keepSigned && !keepVoid && !keepDraft) return false;
    }
    const refTs = sub.signedAt || sub.createdAt;
    if (from && (!refTs || refTs < from)) return false;
    if (to && (!refTs || refTs > to)) return false;
    return true;
  });

  const dir = String(order || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
  filtered.sort((a, b) => (dir === 'desc' ? compareDesc(a, b) : compareDesc(b, a)));

  return {
    tail: cleanTail,
    pages: filtered.map((sub) => extractTechLogPage(sub, formDef, releaseByParent.get(sub.id) || null)),
  };
}
