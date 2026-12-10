// Pure helpers for /logbook/ UI and Node tests. No DOM access.

export function buildHistoryQuery({ from = '', to = '', includeVoid = false, order = 'desc' } = {}) {
  const params = new URLSearchParams();
  const cleanFrom = String(from || '').trim();
  const cleanTo = String(to || '').trim();
  if (cleanFrom) params.set('from', cleanFrom);
  if (cleanTo) params.set('to', cleanTo);
  if (includeVoid) params.set('includeVoid', '1');
  if (String(order || '').toLowerCase() === 'asc') params.set('order', 'asc');
  const s = params.toString();
  return s ? `?${s}` : '';
}

export function buildExportQuery({ tail = '', from = '', to = '', includeVoid = false, includeDrafts = false, order = 'asc' } = {}) {
  const params = new URLSearchParams();
  const cleanTail = String(tail || '').trim().toUpperCase();
  const cleanFrom = String(from || '').trim();
  const cleanTo = String(to || '').trim();
  if (cleanTail) params.set('tail', cleanTail);
  if (cleanFrom) params.set('from', cleanFrom);
  if (cleanTo) params.set('to', cleanTo);
  if (includeVoid) params.set('includeVoid', '1');
  if (includeDrafts) params.set('includeDrafts', '1');
  if (String(order || '').toLowerCase() === 'desc') params.set('order', 'desc');
  const s = params.toString();
  return s ? `?${s}` : '';
}

export function parseDownloadFilename(contentDisposition, fallback) {
  const cd = String(contentDisposition || '');
  const utf8 = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(cd);
  if (utf8) {
    try {
      const decoded = decodeURIComponent(utf8[1].trim().replace(/^["']|["']$/g, ''));
      if (decoded) return decoded;
    } catch {
      // Fall through to quoted ASCII filename
    }
  }
  const match = /filename\s*=\s*"([^"]+)"/i.exec(cd) || /filename\s*=\s*([^;\s]+)/i.exec(cd);
  return match && match[1] ? match[1] : fallback;
}

export function formatRouteSummary(legs = []) {
  const routes = [];
  for (const l of Array.isArray(legs) ? legs : []) {
    if (!l.origin && !l.destination) continue;
    routes.push([l.origin || '?', l.destination || '?']);
  }
  if (!routes.length) return '—';
  const chain = [routes[0][0], routes[0][1]];
  for (let i = 1; i < routes.length; i++) {
    const [orig, dest] = routes[i];
    if (chain[chain.length - 1] === orig) {
      chain.push(dest);
    } else {
      return routes.map(([a, b]) => `${a}→${b}`).join(' · ');
    }
  }
  return chain.join(' → ');
}

export function formatLegCrew(leg = {}) {
  const names = [leg.pic, leg.sic].filter(Boolean);
  if (!names.length) return leg.pf ? `PF: ${leg.pf}` : '—';
  const pf = leg.pf ? ` (${leg.pf})` : '';
  return `${names.join(' / ')}${pf}`;
}

export function formatLegTimes(leg = {}) {
  const parts = [];
  if (leg.blockOut || leg.blockIn) {
    parts.push(`${leg.blockOut || '?'}–${leg.blockIn || '?'}`);
  }
  const totals = [];
  if (leg.blockTotal) totals.push(`${leg.blockTotal} blk`);
  if (leg.flightTotal) totals.push(`${leg.flightTotal} flt`);
  if (totals.length) parts.push(`(${totals.join(' / ')})`);
  return parts.length ? parts.join(' ') : '—';
}

export function formatKpiSummary(summary = {}) {
  return {
    airframeHours: summary.airframeHoursTotal || '—',
    landings: summary.aircraftLandingsTotal || '—',
    apuHours: summary.apuTotal || '—',
    vorDue: summary.vorDueDate || '—',
    latestSerial: summary.latestSerial || '—',
    counts: `${Number(summary.pageCount || 0)} signed · ${Number(summary.totalLegs || 0)} legs · ${Number(summary.openDraftCount || 0)} draft · ${Number(summary.voidCount || 0)} void`,
  };
}
