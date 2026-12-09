/**
 * Pure hooks for Form MX-101 (Aircraft Discrepancy, MEL Deferral & Corrective Action Record).
 * No I/O; `now` and `settings` (`{ melCalendarBasis, melTimeZone }`) are injected by the stage engine.
 */

const CATEGORY_DAYS = Object.freeze({ B: 3, C: 10, D: 120 });

const pad2 = (n) => String(n).padStart(2, '0');

export function formatMdy({ year, month, day }) {
  return `${pad2(month)}/${pad2(day)}/${String(year).padStart(4, '0')}`;
}

export function addCalendarDays({ year, month, day }, offsetDays) {
  const dt = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

export function compareYmd(a, b) {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  return a.day - b.day;
}

/** Parse `YYYY-MM-DD` or `MM/DD/YYYY` into `{ year, month, day }`, rejecting invalid calendar dates. */
export function parsePlainDate(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.includes('T')) return null;
  let y;
  let m;
  let d;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else {
    const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!mdy) return null;
    m = Number(mdy[1]);
    d = Number(mdy[2]);
    y = Number(mdy[3]);
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) return null;
  return { year: y, month: m, day: d };
}

/** Resolve the `{ year, month, day }` calendar date of an instant in UTC or an IANA local zone. */
export function calendarDateForInstant(instant, { melCalendarBasis = 'utc', melTimeZone = null } = {}) {
  const dt = instant instanceof Date ? instant : new Date(instant);
  if (Number.isNaN(dt.getTime())) return null;
  if (melCalendarBasis === 'local' && melTimeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: melTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(dt);
    const get = (type) => Number(parts.find((p) => p.type === type)?.value);
    return { year: get('year'), month: get('month'), day: get('day') };
  }
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth() + 1,
    day: dt.getUTCDate(),
  };
}

/** Convert a wall-clock local date + `HH:MM` / `HHMM` in `timeZone` into a UTC `Date` instant. */
export function localWallClockToInstant(ymd, rawTime, timeZone) {
  const m = /^(\d{1,2}):?(\d{2})$/.exec(String(rawTime ?? '').trim());
  if (!ymd || !m || !timeZone) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return null;

  const targetUtcMs = Date.UTC(ymd.year, ymd.month - 1, ymd.day, hh, mm, 0);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  let guess = targetUtcMs;
  for (let i = 0; i < 2; i++) {
    const parts = fmt.formatToParts(new Date(guess));
    const p = (t) => Number(parts.find((x) => x.type === t)?.value);
    const asUtc = Date.UTC(p('year'), p('month') - 1, p('day'), p('hour'), p('minute'), p('second'));
    guess += targetUtcMs - asUtc;
  }
  return new Date(guess);
}

function selectedCategory(values) {
  const picked = ['A', 'B', 'C', 'D'].filter((c) => values[`melCat${c}`] === true);
  return picked.length === 1 ? picked[0] : null;
}

function intervalDaysForCategory(cat, values) {
  if (!cat) return null;
  if (cat in CATEGORY_DAYS) return CATEGORY_DAYS[cat];
  if (cat === 'A') {
    const raw = String(values.melCatAInterval ?? '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n >= 1 && n <= 3650 ? n : null;
  }
  return null;
}

/**
 * Pure MEL schedule calculator. The day of discovery/deferral is always excluded:
 *   Calendar Day 1 = baseDate + 1 day
 *   Expires        = baseDate + N days at 2359Z (UTC) or 2359 L (local)
 */
export function computeMelSchedule({ deferralDate, discoveredDate, discoveredTime, category, catADays, settings = {} } = {}) {
  const basis = settings?.melCalendarBasis === 'local' ? 'local' : 'utc';
  const tz = settings?.melTimeZone || null;

  let baseYmd = parsePlainDate(deferralDate);
  if (!baseYmd && typeof deferralDate === 'string' && deferralDate.includes('T')) {
    baseYmd = calendarDateForInstant(deferralDate, { melCalendarBasis: basis, melTimeZone: tz });
  }
  if (!baseYmd && discoveredDate) {
    const discYmd = parsePlainDate(discoveredDate);
    if (discYmd && discoveredTime && tz) {
      const instant = localWallClockToInstant(discYmd, discoveredTime, tz);
      if (instant) baseYmd = calendarDateForInstant(instant, { melCalendarBasis: basis, melTimeZone: tz });
    }
    if (!baseYmd) baseYmd = discYmd;
  }
  if (!baseYmd) return {};

  const day1 = addCalendarDays(baseYmd, 1);
  const out = { calendarDay1: formatMdy(day1) };

  const days = category in CATEGORY_DAYS ? CATEGORY_DAYS[category] : category === 'A' && Number.isInteger(catADays) && catADays >= 1 ? catADays : null;
  if (days != null) {
    const exp = addCalendarDays(baseYmd, days);
    const suffix = basis === 'local' ? '2359 L' : '2359Z';
    out.deferralExpires = `${formatMdy(exp)} ${suffix}`;
  }
  return out;
}

export function parseDeferralExpires(raw) {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})\s+2359(?:\s*(Z|L))?$/i.exec(String(raw ?? '').trim());
  if (!m) return null;
  const ymd = parsePlainDate(`${m[1]}/${m[2]}/${m[3]}`);
  if (!ymd) return null;
  const tag = (m[4] || 'Z').toUpperCase();
  return { ymd, basis: tag === 'L' ? 'local' : 'utc' };
}

export function isDeferralOverdue({ deferralExpires, rieUsed = false, notDeferred = false, now = new Date(), settings = {} } = {}) {
  if (notDeferred === true || rieUsed === true || !deferralExpires) return false;
  const parsed = parseDeferralExpires(deferralExpires);
  if (!parsed) return false;
  const tz = parsed.basis === 'local' ? settings?.melTimeZone || 'UTC' : null;
  const today = calendarDateForInstant(now, { melCalendarBasis: parsed.basis, melTimeZone: tz });
  if (!today) return false;
  return compareYmd(today, parsed.ymd) > 0;
}

export function computeStage({ stage, values = {}, locked = {}, settings = {} }) {
  if (stage.id !== 'defer') return {};
  if (values.notDeferred === true) return {};
  const cat = selectedCategory(values);
  const catADays = intervalDaysForCategory('A', values);
  return computeMelSchedule({
    deferralDate: values.deferralDate,
    discoveredDate: locked.discoveredDate,
    discoveredTime: locked.discoveredTime,
    category: cat,
    catADays,
    settings,
  });
}

export function validateStage({ stage, values = {}, locked = {}, now = new Date(), settings = {} }) {
  if (stage.id === 'defer') {
    if (values.notDeferred === true) return [];
    const cat = selectedCategory(values);
    if (cat === 'A' && intervalDaysForCategory('A', values) == null) {
      return ['Category A deferrals require a positive calendar-day interval (melCatAInterval)'];
    }
    return [];
  }
  if (stage.id === 'rts') {
    const all = { ...locked, ...values };
    if (
      isDeferralOverdue({
        deferralExpires: all.deferralExpires,
        rieUsed: all.rieUsed === true,
        notDeferred: all.notDeferred === true,
        now,
        settings,
      })
    ) {
      return [`MEL deferral expired (${all.deferralExpires}); stage "${stage.title}" cannot be signed without Repair Interval Extension (RIE)`];
    }
  }
  return [];
}

export default { computeStage, validateStage };
