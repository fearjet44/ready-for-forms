import { json } from '../http.js';
import { SUBMISSION_STATUSES } from '../storage/repository.js';
import { resolveCrewPickList, resolveTailPickList } from './org-settings.js';
import { getTailLogbookHistory, listTechLogTails, resolveCarryForward } from './tech-log-service.js';

const FORM = '([a-z0-9-]+)';
const TAIL = '([A-Za-z0-9-]{1,20})';

function parseDateParam(raw, boundary) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateOnly) {
    const [, yStr, mStr, dStr] = dateOnly;
    const y = Number(yStr);
    const m = Number(mStr);
    const d = Number(dStr);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
      throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400, expose: true });
    }
    return boundary === 'end' ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
  }
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) {
    throw Object.assign(new Error(`Invalid date parameter "${s}"`), { status: 400, expose: true });
  }
  return parsed.toISOString();
}

function clampInt(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * Routes for carry-forward lookup, crew/tail pick lists, and per-tail logbook history.
 */
export function techLogRoutes({ repo, registry, requireAuth }) {
  const formRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['forms:read'] })(fn);
  const logbookRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['forms:read', 'records:read'] })(fn);

  return [
    [
      'GET',
      new RegExp(`^/api/forms/${FORM}/carry-forward$`),
      formRead(async ({ url }, [id]) => {
        const form = registry.get(id);
        const tail = url.searchParams.get('tail') || '';
        return json(200, await resolveCarryForward({ form, tail, repo }));
      }),
    ],
    [
      'GET',
      /^\/api\/pick-lists$/,
      formRead(async () => {
        const [crew, tails] = await Promise.all([resolveCrewPickList(repo), resolveTailPickList(repo)]);
        return json(200, { crew, tails });
      }),
    ],
    [
      'GET',
      /^\/api\/tech-log\/tails$/,
      logbookRead(async () => json(200, { tails: await listTechLogTails({ repo, registry }) })),
    ],
    [
      'GET',
      new RegExp(`^/api/tech-log/tails/${TAIL}/history$`),
      logbookRead(async ({ url }, [tailParam]) => {
        const q = url.searchParams;
        const status = (q.get('status') || '').trim() || null;
        if (status && !SUBMISSION_STATUSES.includes(status)) {
          return json(400, { error: `Invalid status "${status}"` });
        }
        const rawOrder = (q.get('order') || 'desc').trim().toLowerCase();
        if (rawOrder !== 'asc' && rawOrder !== 'desc') {
          return json(400, { error: 'order must be asc or desc' });
        }
        const includeVoid = ['1', 'true', 'yes'].includes(String(q.get('includeVoid') || '').trim().toLowerCase());
        const from = parseDateParam(q.get('from'), 'start');
        const to = parseDateParam(q.get('to'), 'end');
        const result = await getTailLogbookHistory({
          repo,
          registry,
          tail: decodeURIComponent(tailParam),
          status,
          from,
          to,
          includeVoid,
          order: rawOrder,
          limit: clampInt(q.get('limit'), 50, 1, 200),
          offset: clampInt(q.get('offset'), 0, 0, 1_000_000),
        });
        return json(200, result);
      }),
    ],
  ];
}
