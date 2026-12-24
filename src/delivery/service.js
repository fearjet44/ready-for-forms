import { createHash, randomBytes } from 'node:crypto';
import { getAdapter, listAdapterMetadata } from './adapters/index.js';
import {
  decryptDeliverySecret,
  encryptDeliverySecret,
  formatSecretHint,
  generateWebhookSecret,
  hashDownloadToken,
} from './crypto.js';
import { DeliveryError } from './errors.js';
import { buildBatchCompletedArtifacts, buildBatchZipPackage, buildFormSignedArtifacts, buildTestArtifacts } from './payload.js';

export const BACKOFF_SECONDS = Object.freeze([30, 120, 600, 1800, 7200]);

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function normalizeSecretResult(rawResult) {
  if (!rawResult) return null;
  if (rawResult.secretObj) {
    return {
      secretObj: rawResult.secretObj,
      hint: rawResult.hint ?? null,
      signingSecret: rawResult.signingSecret ?? null,
    };
  }
  if (rawResult.signingSecret) {
    return {
      secretObj: rawResult,
      hint: formatSecretHint(rawResult.signingSecret),
      signingSecret: rawResult.signingSecret,
    };
  }
  return { secretObj: rawResult, hint: null, signingSecret: null };
}

function badRequest(message, code = 'invalid_delivery_destination') {
  return Object.assign(new Error(message), { status: 400, code, expose: true });
}

function normalizeEventsForScope(scopeType, rawEvents, _registry) {
  const defaultEvents = scopeType === 'batch' ? ['batch.completed'] : ['form.signed'];
  const list = rawEvents == null ? defaultEvents : Array.isArray(rawEvents) ? rawEvents : [rawEvents];
  const unique = [...new Set(list.map((e) => String(e).trim()).filter(Boolean))];
  if (!unique.length) throw badRequest('Select at least one delivery event');
  for (const e of unique) {
    if (e !== 'form.signed' && e !== 'batch.completed') {
      throw badRequest(`Unsupported delivery event "${e}"`);
    }
  }
  if (scopeType === 'batch' && unique.some((e) => e !== 'batch.completed')) {
    throw badRequest('Batch-scoped destinations can only subscribe to batch.completed');
  }
  if (scopeType === 'form') {
    if (unique.some((e) => e !== 'form.signed')) {
      throw badRequest('Form-scoped destinations can only subscribe to form.signed');
    }
  }
  return unique;
}

function validateScopeForm(scopeType, rawFormId, registry) {
  if (!['org', 'form', 'batch'].includes(scopeType)) {
    throw badRequest(`Invalid destination scope "${scopeType}"`);
  }
  const cleanFormId = rawFormId == null || rawFormId === '' ? null : String(rawFormId).trim().toLowerCase();
  if (scopeType === 'form') {
    if (!cleanFormId) throw badRequest('formId is required when scopeType is "form"');
    if (registry) {
      try {
        registry.get(cleanFormId);
      } catch {
        throw badRequest(`Unknown form "${cleanFormId}"`, 'unknown_form');
      }
    }
    return cleanFormId;
  }
  if (cleanFormId) throw badRequest('formId is only allowed when scopeType is "form"');
  return null;
}

export function createDeliveryService({
  repo,
  registry = null,
  config,
  send,
  fetchImpl,
  dnsLookup,
  logger = console,
  now = () => new Date(),
  workerId = `r4f-${process.pid}-${randomBytes(3).toString('hex')}`,
}) {
  let timer = null;
  let polling = false;
  let stopped = false;

  const clock = () => (typeof now === 'function' ? now() : new Date(now));
  const deliveryCfg = () => config?.delivery || {
    publicUrl: '',
    downloadTtlMinutes: 15,
    pollIntervalMs: 5000,
    maxAttempts: 5,
    allowPrivateUrls: false,
    workerEnabled: true,
  };

  function kick() {
    if (!timer || stopped) return;
    queueMicrotask(() => {
      void processDueJobs().catch((err) => logger.warn?.(`[delivery] worker kick failed: ${err.message}`));
    });
  }

  async function executeClaimedJob(job) {
    const dest = job.destinationId != null ? await repo.getDeliveryDestination(job.destinationId, { includeSecret: true }) : null;
    try {
      if (!dest) {
        throw new DeliveryError('Configured destination no longer exists', { retryable: false, code: 'destination_deleted' });
      }
      const adapter = getAdapter(job.adapter);
      const secret = dest.secretEncrypted ? decryptDeliverySecret(dest.secretEncrypted, config?.auth?.mfaKey) : null;
      const baseUrl = deliveryCfg().publicUrl || job.payloadMeta?.baseUrl || '';
      const downloadTtlMinutes = deliveryCfg().downloadTtlMinutes || 15;
      const currentNow = clock();

      const includeDownloadUrl = job.adapter === 'webhook' && dest.config?.includeDownloadUrl !== false;

      let artifacts;
      if (job.eventType === 'form.signed') {
        artifacts = await buildFormSignedArtifacts({
          repo,
          registry,
          submissionId: job.entityId,
          jobId: job.id,
          baseUrl,
          downloadTtlMinutes,
          includeValues: dest.config?.includeValues !== false,
          includeDownloadUrl,
          now: currentNow,
        });
      } else if (job.eventType === 'batch.completed') {
        artifacts = await buildBatchCompletedArtifacts({
          repo,
          batchId: job.entityId,
          jobId: job.id,
          baseUrl,
          downloadTtlMinutes,
          includeDownloadUrl,
          now: currentNow,
        });
      } else if (job.eventType === 'delivery.test') {
        artifacts = buildTestArtifacts({ destination: dest, jobId: job.id, now: currentNow });
      } else {
        throw new DeliveryError(`Unsupported delivery event "${job.eventType}"`, { retryable: false, code: 'unsupported_event' });
      }

      const res = await adapter.deliver({
        destination: dest,
        job,
        secret,
        artifacts,
        config,
        send,
        fetchImpl,
        dnsLookup,
        now: currentNow,
      });

      const finished = await repo.completeDeliveryJob(job.id, {
        status: 'succeeded',
        completedAt: clock().toISOString(),
        lastError: null,
        responseStatus: res.responseStatus ?? null,
        externalId: res.externalId ?? null,
        payloadMeta: {
          ...(job.payloadMeta || {}),
          ...(artifacts.meta || {}),
          ...(res.meta || {}),
          ...(res.dryRun ? { dryRun: true } : {}),
        },
      });
      await repo.appendAudit({
        actorUserId: null,
        action: 'delivery.succeeded',
        entityType: 'delivery_job',
        entityId: job.id,
        details: {
          adapter: job.adapter,
          eventType: job.eventType,
          entityType: job.entityType,
          entityId: job.entityId,
          formId: job.formId,
          attempts: finished.attempts,
          responseStatus: finished.responseStatus,
          dryRun: Boolean(res.dryRun),
        },
      });
      return finished;
    } catch (err) {
      const retryable = err instanceof DeliveryError ? err.retryable : true;
      const exhausted = !retryable || job.attempts >= job.maxAttempts;
      const status = exhausted ? 'dead' : 'failed';
      const nowTime = clock();
      const delaySec = BACKOFF_SECONDS[Math.min(Math.max(job.attempts - 1, 0), BACKOFF_SECONDS.length - 1)];
      const nextAttemptAt = exhausted ? null : new Date(nowTime.getTime() + delaySec * 1000).toISOString();
      const lastError = String(err?.message || 'Delivery failed').slice(0, 500);
      const responseStatus = err instanceof DeliveryError ? err.responseStatus : null;

      const updated = await repo.completeDeliveryJob(job.id, {
        status,
        completedAt: exhausted ? nowTime.toISOString() : null,
        nextAttemptAt,
        lastError,
        responseStatus,
      });
      await repo.appendAudit({
        actorUserId: null,
        action: exhausted ? 'delivery.dead' : 'delivery.failed',
        entityType: 'delivery_job',
        entityId: job.id,
        details: {
          adapter: job.adapter,
          eventType: job.eventType,
          entityType: job.entityType,
          entityId: job.entityId,
          formId: job.formId,
          attempts: updated.attempts,
          maxAttempts: updated.maxAttempts,
          retryable: !exhausted,
          responseStatus,
        },
      });
      return updated;
    }
  }

  async function processDueJobs({ limit = 10 } = {}) {
    if (!repo) return [];
    const currentNow = clock();
    const staleBefore = new Date(currentNow.getTime() - 5 * 60_000).toISOString();
    const claimed = await repo.claimDueDeliveryJobs({
      limit,
      workerId,
      now: currentNow.toISOString(),
      staleBefore,
    });
    const results = [];
    for (const job of claimed) {
      results.push(await executeClaimedJob(job));
    }
    await repo.deleteExpiredDeliveryDownloadTokens({ now: currentNow.toISOString() }).catch(() => {});
    return results;
  }

  async function createDestination(input, { actorUserId = null } = {}) {
    const adapterName = String(input?.adapter || '').trim().toLowerCase();
    const adapter = getAdapter(adapterName);
    const scopeType = String(input?.scopeType || 'org').trim().toLowerCase();
    const formId = validateScopeForm(scopeType, input?.formId, registry);
    const events = normalizeEventsForScope(scopeType, input?.events, registry);
    const cleanConfig = adapter.validateConfig(input?.config || {}, {
      allowPrivateUrls: deliveryCfg().allowPrivateUrls,
    });
    const rawSecretInput = input?.credentials !== undefined ? input.credentials : input?.signingSecret;
    const secretRes = normalizeSecretResult(adapter.validateSecret(rawSecretInput, { isUpdate: false, hasExisting: false }));

    let secretEncrypted = null;
    let secretHint = null;
    if (secretRes) {
      secretEncrypted = encryptDeliverySecret(secretRes.secretObj, config?.auth?.mfaKey);
      secretHint = secretRes.hint;
    }

    const destination = await repo.createDeliveryDestination({
      name: input?.name,
      adapter: adapterName,
      scopeType,
      formId,
      events,
      enabled: input?.enabled !== false,
      config: cleanConfig,
      secretEncrypted,
      secretHint,
      actorUserId,
    });
    return {
      destination,
      ...(secretRes?.signingSecret ? { signingSecret: secretRes.signingSecret } : {}),
    };
  }

  async function updateDestination(id, input, { actorUserId = null } = {}) {
    const existing = await repo.getDeliveryDestination(Number(id), { includeSecret: true });
    if (!existing) throw Object.assign(new Error(`Delivery destination ${id} not found`), { status: 404, expose: true });

    const adapter = getAdapter(existing.adapter);
    const events =
      input?.events !== undefined
        ? normalizeEventsForScope(existing.scopeType, input.events, registry)
        : undefined;
    const cleanConfig =
      input?.config !== undefined
        ? adapter.validateConfig(input.config, { allowPrivateUrls: deliveryCfg().allowPrivateUrls })
        : undefined;

    let secretEncrypted = undefined;
    let secretHint = undefined;
    let returnedSecret = null;
    const rawUpdateSecret = input?.credentials !== undefined ? input.credentials : input?.signingSecret;
    if (rawUpdateSecret !== undefined && rawUpdateSecret !== null && rawUpdateSecret !== '') {
      const secretRes = normalizeSecretResult(
        adapter.validateSecret(rawUpdateSecret, { isUpdate: true, hasExisting: Boolean(existing.secretEncrypted) }),
      );
      if (secretRes) {
        secretEncrypted = encryptDeliverySecret(secretRes.secretObj, config?.auth?.mfaKey);
        secretHint = secretRes.hint;
        returnedSecret = secretRes.signingSecret;
      }
    }

    const destination = await repo.updateDeliveryDestination(existing.id, {
      name: input?.name,
      enabled: input?.enabled,
      events,
      config: cleanConfig,
      secretEncrypted,
      secretHint,
      actorUserId,
    });
    return {
      destination,
      ...(returnedSecret ? { signingSecret: returnedSecret } : {}),
    };
  }

  async function rotateDestinationSecret(id, { actorUserId = null } = {}) {
    const existing = await repo.getDeliveryDestination(Number(id), { includeSecret: false });
    if (!existing) throw Object.assign(new Error(`Delivery destination ${id} not found`), { status: 404, expose: true });
    if (existing.adapter !== 'webhook') {
      throw badRequest('Secret rotation is only supported for webhook destinations', 'secret_not_supported');
    }
    const signingSecret = generateWebhookSecret();
    const secretEncrypted = encryptDeliverySecret({ signingSecret }, config?.auth?.mfaKey);
    const secretHint = formatSecretHint(signingSecret);
    const destination = await repo.updateDeliveryDestination(existing.id, {
      secretEncrypted,
      secretHint,
      actorUserId,
    });
    return { destination, signingSecret };
  }

  async function enqueueForTargets({ destinations, eventType, entityType, entityId, formId = null, keyPrefix, meta = {}, baseUrl = '', actorUserId = null }) {
    const queued = [];
    const maxAttempts = deliveryCfg().maxAttempts || 5;
    for (const d of destinations) {
      const { job, created } = await repo.enqueueDeliveryJob({
        destinationId: d.id,
        destinationName: d.name,
        adapter: d.adapter,
        eventType,
        entityType,
        entityId,
        formId,
        idempotencyKey: `${keyPrefix}:dest:${d.id}`,
        maxAttempts,
        payloadMeta: { ...meta, ...(baseUrl ? { baseUrl } : {}) },
        createdBy: actorUserId,
        nextAttemptAt: clock().toISOString(),
      });
      if (created) {
        await repo.appendAudit({
          actorUserId,
          action: 'delivery.enqueued',
          entityType: 'delivery_job',
          entityId: job.id,
          details: {
            destinationId: d.id,
            adapter: d.adapter,
            eventType,
            targetEntityType: entityType,
            targetEntityId: entityId,
            formId,
          },
        });
      }
      queued.push(job);
    }
    if (queued.length) kick();
    return queued;
  }

  return Object.freeze({
    ADAPTERS: listAdapterMetadata(),

    listDestinations: (filters) => repo.listDeliveryDestinations(filters),
    createDestination,
    updateDestination,
    rotateDestinationSecret,
    deleteDestination: async (id, { actorUserId = null } = {}) => repo.deleteDeliveryDestination(Number(id), { actorUserId }),

    listJobs: (filters) => repo.listDeliveryJobs(filters),
    getJobCounts: (filters) => repo.getDeliveryJobCounts(filters),

    async enqueueFormSigned({ submissionId, formId, serial = null, actorUserId = null, baseUrl = '' } = {}) {
      if (!repo) return [];
      const [orgDests, formDests] = await Promise.all([
        repo.listDeliveryDestinations({ scopeType: 'org', enabledOnly: true, eventType: 'form.signed' }),
        repo.listDeliveryDestinations({ scopeType: 'form', formId, enabledOnly: true, eventType: 'form.signed' }),
      ]);
      const targets = [...orgDests, ...formDests];
      if (!targets.length) return [];
      return enqueueForTargets({
        destinations: targets,
        eventType: 'form.signed',
        entityType: 'submission',
        entityId: Number(submissionId),
        formId,
        keyPrefix: `form.signed:${submissionId}`,
        meta: { submissionId: Number(submissionId), formId, ...(serial ? { serial } : {}) },
        baseUrl,
        actorUserId,
      });
    },

    async enqueueBatchCompleted({ batchId, actorUserId = null, baseUrl = '', triggerKey = 'complete' } = {}) {
      if (!repo) return [];
      const [orgDests, batchDests] = await Promise.all([
        repo.listDeliveryDestinations({ scopeType: 'org', enabledOnly: true, eventType: 'batch.completed' }),
        repo.listDeliveryDestinations({ scopeType: 'batch', enabledOnly: true, eventType: 'batch.completed' }),
      ]);
      const targets = [...orgDests, ...batchDests];
      if (!targets.length) return [];
      return enqueueForTargets({
        destinations: targets,
        eventType: 'batch.completed',
        entityType: 'batch',
        entityId: Number(batchId),
        formId: null,
        keyPrefix: `batch.completed:${batchId}:${triggerKey}`,
        meta: { batchId: Number(batchId), triggerKey },
        baseUrl,
        actorUserId,
      });
    },

    async sendTestDelivery(destinationId, { actorUserId = null, baseUrl = '' } = {}) {
      const dest = await repo.getDeliveryDestination(Number(destinationId));
      if (!dest) throw Object.assign(new Error(`Delivery destination ${destinationId} not found`), { status: 404, expose: true });
      const { job } = await repo.enqueueDeliveryJob({
        destinationId: dest.id,
        destinationName: dest.name,
        adapter: dest.adapter,
        eventType: 'delivery.test',
        entityType: 'destination',
        entityId: dest.id,
        formId: dest.formId,
        idempotencyKey: `delivery.test:${dest.id}:${Date.now()}:${randomBytes(4).toString('hex')}`,
        maxAttempts: 1,
        payloadMeta: { test: true, ...(baseUrl ? { baseUrl } : {}) },
        createdBy: actorUserId,
        nextAttemptAt: clock().toISOString(),
      });
      await repo.appendAudit({
        actorUserId,
        action: 'delivery.enqueued',
        entityType: 'delivery_job',
        entityId: job.id,
        details: { destinationId: dest.id, adapter: dest.adapter, eventType: 'delivery.test', targetEntityType: 'destination', targetEntityId: dest.id },
      });
      const claimed = await repo.claimDeliveryJobById(job.id, { workerId, now: clock().toISOString() });
      if (!claimed) return job;
      return executeClaimedJob(claimed);
    },

    async retryJob(jobId, { actorUserId = null } = {}) {
      const job = await repo.retryDeliveryJob(Number(jobId), { now: clock().toISOString(), actorUserId });
      kick();
      return job;
    },

    async resolveDownloadToken({ rawToken } = {}) {
      if (!repo) throw Object.assign(new Error('Downloads require a database'), { status: 503, expose: true });
      const tokenHash = hashDownloadToken(rawToken);
      const currentNow = clock();
      const token = await repo.consumeDeliveryDownloadToken(tokenHash, { now: currentNow.toISOString() });
      if (!token) {
        throw Object.assign(new Error('Delivery download link is invalid or expired'), { status: 404, code: 'download_token_invalid', expose: true });
      }
      if (token.entityType === 'submission') {
        const sub = await repo.getSubmission(token.entityId);
        if (!sub || !sub.hasPdf || sub.status === 'void') {
          throw Object.assign(new Error('Signed PDF is unavailable'), { status: 404, expose: true });
        }
        const bytes = await repo.getSubmissionPdf(sub.id);
        if (!bytes) throw Object.assign(new Error('Signed PDF is unavailable'), { status: 404, expose: true });
        const digest = sha256(bytes);
        if (sub.pdfSha256 && digest !== sub.pdfSha256) {
          throw Object.assign(new Error('Stored PDF failed SHA-256 integrity check'), { status: 500, expose: true });
        }
        const safeSerial = sub.serial ? `-${sub.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        const filename = `${sub.formId}${safeSerial}-record-${sub.id}.pdf`;
        await repo.appendAudit({
          actorUserId: null,
          action: 'delivery.download',
          entityType: 'submission',
          entityId: sub.id,
          details: { jobId: token.jobId, downloadCount: token.downloadCount, sha256: digest },
        });
        return { bytes, filename, contentType: 'application/pdf', sha256: digest };
      }

      const pkg = await buildBatchZipPackage({ repo, batchId: token.entityId, now: currentNow });
      await repo.appendAudit({
        actorUserId: null,
        action: 'delivery.download',
        entityType: 'batch',
        entityId: pkg.batch.id,
        details: { jobId: token.jobId, downloadCount: token.downloadCount, sha256: pkg.zipSha256 },
      });
      return { bytes: pkg.zipBytes, filename: pkg.zipFilename, contentType: 'application/zip', sha256: pkg.zipSha256 };
    },

    processDueJobs,

    startWorker() {
      if (timer || !repo) return;
      stopped = false;
      const tick = async () => {
        if (polling || stopped) return;
        polling = true;
        try {
          await processDueJobs();
        } catch (err) {
          logger.warn?.(`[delivery] worker poll error: ${err.message}`);
        } finally {
          polling = false;
        }
      };
      timer = setInterval(tick, deliveryCfg().pollIntervalMs);
      timer.unref?.();
    },

    stopWorker() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  });
}
