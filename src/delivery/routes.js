import { file, json } from '../http.js';
import { DELIVERY_ADAPTERS, DELIVERY_JOB_STATUSES, DELIVERY_SCOPE_TYPES } from '../storage/repository.js';

const ID = '(\\d{1,12})';

/**
 * Derive an external origin/base URL from config.delivery.publicUrl or incoming request headers.
 */
export function resolveRequestBaseUrl(req, config) {
  if (config?.delivery?.publicUrl) return config.delivery.publicUrl;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (!host || /[\s/\\]/.test(host)) return '';
  const protoRaw = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const proto = protoRaw === 'https' || protoRaw === 'http' ? protoRaw : req?.socket?.encrypted ? 'https' : 'http';
  return `${proto}://${host}`;
}

function clampInt(raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/**
 * Delivery destination CRUD, outbox monitor & manual retry (Admin MFA required),
 * plus short-lived unauthenticated artifact download tokens for webhooks.
 */
export function deliveryRoutes({ config, repo, registry, deliveryService, requireAuth }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const needDb = () => {
    if (!repo || !deliveryService) {
      throw Object.assign(new Error('Delivery controls require a database'), { status: 503, expose: true });
    }
  };

  return [
    [
      'GET',
      /^\/api\/admin\/delivery\/destinations$/,
      adminHuman(async ({ url }) => {
        needDb();
        const q = url.searchParams;
        const scopeType = (q.get('scopeType') || '').trim() || null;
        if (scopeType && !DELIVERY_SCOPE_TYPES.includes(scopeType)) {
          return json(400, { error: `Invalid scopeType "${scopeType}"` });
        }
        const formId = (q.get('formId') || '').trim() || null;
        const destinations = await deliveryService.listDestinations({ scopeType, formId });
        return json(200, {
          destinations,
          adapters: deliveryService.ADAPTERS,
          forms: registry ? registry.list({ includeInactive: true }).map((f) => ({ id: f.id, title: f.title, active: f.active })) : [],
          allowPrivateUrls: Boolean(config?.delivery?.allowPrivateUrls),
          publicUrl: config?.delivery?.publicUrl || '',
          downloadTtlMinutes: config?.delivery?.downloadTtlMinutes || 15,
          dryRun: Boolean(config?.dryRun),
          mailReady: Boolean(config?.dryRun || (config?.missing?.length ?? 0) === 0),
        });
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/delivery\/destinations$/,
      adminHuman(async ({ body, auth }) => {
        needDb();
        const out = await deliveryService.createDestination(body || {}, { actorUserId: auth.user.id });
        return json(201, out);
      }),
    ],
    [
      'PATCH',
      new RegExp(`^/api/admin/delivery/destinations/${ID}$`),
      adminHuman(async ({ body, auth }, [id]) => {
        needDb();
        const out = await deliveryService.updateDestination(Number(id), body || {}, { actorUserId: auth.user.id });
        return json(200, out);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/delivery/destinations/${ID}/rotate-secret$`),
      adminHuman(async ({ auth }, [id]) => {
        needDb();
        const out = await deliveryService.rotateDestinationSecret(Number(id), { actorUserId: auth.user.id });
        return json(200, out);
      }),
    ],
    [
      'DELETE',
      new RegExp(`^/api/admin/delivery/destinations/${ID}$`),
      adminHuman(async ({ auth }, [id]) => {
        needDb();
        const deleted = await deliveryService.deleteDestination(Number(id), { actorUserId: auth.user.id });
        if (!deleted) return json(404, { error: 'Delivery destination not found' });
        return json(200, { deleted: true, id: Number(id) });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/delivery/destinations/${ID}/test$`),
      adminHuman(async ({ req, auth }, [id]) => {
        needDb();
        const job = await deliveryService.sendTestDelivery(Number(id), {
          actorUserId: auth.user.id,
          baseUrl: resolveRequestBaseUrl(req, config),
        });
        return json(200, { job });
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/delivery\/jobs$/,
      adminHuman(async ({ url }) => {
        needDb();
        const q = url.searchParams;
        const status = (q.get('status') || '').trim() || null;
        if (status && !DELIVERY_JOB_STATUSES.includes(status)) {
          return json(400, { error: `Invalid status "${status}"` });
        }
        const adapter = (q.get('adapter') || '').trim() || null;
        if (adapter && !DELIVERY_ADAPTERS.includes(adapter)) {
          return json(400, { error: `Invalid adapter "${adapter}"` });
        }
        const destinationIdRaw = (q.get('destinationId') || '').trim();
        const destinationId = destinationIdRaw && /^\d+$/.test(destinationIdRaw) ? Number(destinationIdRaw) : null;
        const entityType = (q.get('entityType') || '').trim() || null;
        const entityIdRaw = (q.get('entityId') || '').trim();
        const entityId = entityIdRaw && /^\d+$/.test(entityIdRaw) ? Number(entityIdRaw) : null;
        const formId = (q.get('formId') || '').trim() || null;
        const limit = clampInt(q.get('limit'), 100, 1, 200);
        const offset = clampInt(q.get('offset'), 0, 0, 1_000_000);

        const [jobs, counts] = await Promise.all([
          deliveryService.listJobs({ status, destinationId, adapter, formId, entityType, entityId, limit, offset }),
          deliveryService.getJobCounts({ formId }),
        ]);
        return json(200, { jobs, counts });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/delivery/jobs/${ID}/retry$`),
      adminHuman(async ({ auth }, [id]) => {
        needDb();
        const job = await deliveryService.retryJob(Number(id), { actorUserId: auth.user.id });
        return json(200, { job });
      }),
    ],
    [
      'GET',
      /^\/api\/delivery\/download\/([A-Za-z0-9_-]{20,128})$/,
      async (_ctx, [rawToken]) => {
        needDb();
        const out = await deliveryService.resolveDownloadToken({ rawToken });
        const resp = file(out.bytes, out.filename, { type: out.contentType, disposition: 'attachment' });
        resp.headers['X-Content-SHA256'] = out.sha256;
        return resp;
      },
    ],
  ];
}
