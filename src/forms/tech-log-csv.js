export const TECH_LOG_PAGE_COLUMNS = Object.freeze([
  'submission_id',
  'tail',
  'serial',
  'serial_status',
  'status',
  'signer_name',
  'signed_at_utc',
  'pdf_sha256',
  'leg_count',
  'airframe_hours_to_date',
  'airframe_hours_this_page',
  'airframe_hours_total',
  'aircraft_landings_to_date',
  'aircraft_landings_this_page',
  'aircraft_landings_total',
  'apu_to_date',
  'apu_this_page',
  'apu_total',
  'pic_holds',
  'sic_holds',
  'vor_date_of_check',
  'vor_place',
  'vor_check_type',
  'vor_brg_error_1',
  'vor_brg_error_2',
  'vor_new_due_date',
  'vor_due_date',
  'return_date',
  'entered_by',
  'remarks',
  'linked_release_id',
  'linked_release_serial',
  'linked_release_status',
  'linked_release_signer',
  'linked_release_signed_at_utc',
  'void_reason',
  'voided_at_utc',
  'created_at_utc',
]);

export const TECH_LOG_LEG_COLUMNS = Object.freeze([
  'submission_id',
  'tail',
  'serial',
  'serial_status',
  'status',
  'signer_name',
  'signed_at_utc',
  'pdf_sha256',
  'leg',
  'date',
  'duty_start',
  'duty_stop',
  'duty_total',
  'regulation',
  'pic',
  'sic',
  'pf',
  'pax_count',
  'cargo_only',
  'origin',
  'destination',
  'block_out',
  'block_in',
  'block_total',
  'hobbs_out',
  'hobbs_in',
  'flight_total',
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
]);

/** RFC 4180 quoting with spreadsheet formula-injection neutralization. */
export function csvCell(value, { text = false } = {}) {
  let s = value == null ? '' : String(value);
  if (text) {
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  } else if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-]?\d+(?:\.\d+)?$/.test(s))) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function utc(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function renderCsv(columns, rows) {
  const lines = [columns.join(','), ...rows.map((cells) => cells.join(','))];
  return {
    csv: `\uFEFF${lines.join('\r\n')}\r\n`,
    rowCount: rows.length,
  };
}

/** Serialize extracted Tech Log pages to RFC 4180 CSV (one row per page). */
export function techLogPagesCsv(pages = []) {
  const rows = (Array.isArray(pages) ? pages : []).map((p) => {
    const totals = p?.totals || {};
    const vor = p?.vor || {};
    const rel = p?.linkedRelease || null;
    return [
      csvCell(p?.id),
      csvCell(p?.tail),
      csvCell(p?.serial),
      csvCell(p?.serialStatus),
      csvCell(p?.status),
      csvCell(p?.signerName, { text: true }),
      csvCell(utc(p?.signedAt)),
      csvCell(p?.pdfSha256),
      csvCell(p?.legCount ?? (Array.isArray(p?.legs) ? p.legs.length : 0)),
      csvCell(totals.airframeHoursToDate),
      csvCell(totals.airframeHoursThisPage),
      csvCell(totals.airframeHoursTotal),
      csvCell(totals.aircraftLandingsToDate),
      csvCell(totals.aircraftLandingsThisPage),
      csvCell(totals.aircraftLandingsTotal),
      csvCell(totals.apuToDate),
      csvCell(totals.apuThisPage),
      csvCell(totals.apuTotal),
      csvCell(totals.picHolds),
      csvCell(totals.sicHolds),
      csvCell(vor.dateOfCheck),
      csvCell(vor.place, { text: true }),
      csvCell(vor.checkType, { text: true }),
      csvCell(vor.brgError1),
      csvCell(vor.brgError2),
      csvCell(vor.newDueDate),
      csvCell(vor.dueDate),
      csvCell(p?.returnDate),
      csvCell(p?.enteredBy, { text: true }),
      csvCell(p?.remarks, { text: true }),
      csvCell(rel ? rel.id : ''),
      csvCell(rel ? rel.serial : ''),
      csvCell(rel ? rel.status : ''),
      csvCell(rel ? rel.signerName : '', { text: true }),
      csvCell(rel ? utc(rel.signedAt) : ''),
      csvCell(p?.voidReason, { text: true }),
      csvCell(utc(p?.voidedAt)),
      csvCell(utc(p?.createdAt)),
    ];
  });
  return renderCsv(TECH_LOG_PAGE_COLUMNS, rows);
}

/** Flatten extracted Tech Log pages to RFC 4180 CSV (one row per populated leg). */
export function techLogLegsCsv(pages = []) {
  const rows = [];
  for (const p of Array.isArray(pages) ? pages : []) {
    const legs = Array.isArray(p?.legs) ? p.legs : [];
    for (const l of legs) {
      rows.push([
        csvCell(p?.id),
        csvCell(p?.tail),
        csvCell(p?.serial),
        csvCell(p?.serialStatus),
        csvCell(p?.status),
        csvCell(p?.signerName, { text: true }),
        csvCell(utc(p?.signedAt)),
        csvCell(p?.pdfSha256),
        csvCell(l?.leg),
        csvCell(l?.date),
        csvCell(l?.dutyStart),
        csvCell(l?.dutyStop),
        csvCell(l?.dutyTotal),
        csvCell(l?.regulation),
        csvCell(l?.pic, { text: true }),
        csvCell(l?.sic, { text: true }),
        csvCell(l?.pf),
        csvCell(l?.paxCount),
        csvCell(l?.cargoOnly ? 'true' : 'false'),
        csvCell(l?.origin, { text: true }),
        csvCell(l?.destination, { text: true }),
        csvCell(l?.blockOut),
        csvCell(l?.blockIn),
        csvCell(l?.blockTotal),
        csvCell(l?.hobbsOut),
        csvCell(l?.hobbsIn),
        csvCell(l?.flightTotal),
        csvCell(l?.fuelUsed),
        csvCell(l?.fuelRemaining),
        csvCell(l?.takeoffsDay),
        csvCell(l?.takeoffsNight),
        csvCell(l?.landingsDay),
        csvCell(l?.landingsNight),
        csvCell(l?.nightHours),
        csvCell(l?.ifrHours),
        csvCell(l?.approachType, { text: true }),
        csvCell(l?.togw),
        csvCell(l?.matogw),
        csvCell(l?.computedCg),
        csvCell(l?.cgFwd),
        csvCell(l?.cgAft),
      ]);
    }
  }
  return renderCsv(TECH_LOG_LEG_COLUMNS, rows);
}

const sanitizeFilenamePart = (val, fallback) => {
  const clean = String(val ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean || fallback;
};

const datePortion = (isoOrDate) => {
  if (!isoOrDate) return '';
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(isoOrDate).trim());
  if (m) return m[1];
  const dt = new Date(isoOrDate);
  return Number.isNaN(dt.getTime()) ? '' : dt.toISOString().slice(0, 10);
};

/** Build a filesystem-safe download filename for Tech Log CSV exports. */
export function buildTechLogExportFilename({ kind, tail = null, from = null, to = null, now = new Date() }) {
  const kindPart = sanitizeFilenamePart(kind, 'export');
  const scopePart = tail ? sanitizeFilenamePart(String(tail).toUpperCase(), 'tail') : 'all';
  const fromDate = datePortion(from);
  const toDate = datePortion(to);
  const datePart =
    fromDate || toDate
      ? `${sanitizeFilenamePart(fromDate, 'start')}_to_${sanitizeFilenamePart(toDate, 'end')}`
      : now.toISOString().slice(0, 10);
  return `tech-log-${kindPart}-${scopePart}-${datePart}.csv`;
}
