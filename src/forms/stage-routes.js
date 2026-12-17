import { json, pdf } from '../http.js';
import { resolveRequestBaseUrl } from '../delivery/routes.js';
import { resolveFormVersion } from './registry.js';
import { createDraft, instanceDetail, renderInstancePreview, signStage, skipStage, updateDraft } from './stages-service.js';
import { resolveInstanceStages, supportsInstances } from './stages.js';

const ID = '(\\d{1,12})';
const FORM = '([a-z0-9-]+)';

/** Multi-stage form instance routes (drafts, stage signing, discard) plus admin submission void. */
export function stageRoutes({ config, repo, registry, deliveryService = null, requireAuth, send, auth, pdfSigner = null, limitSubmit, logger = console }) {
  const formRead = (fn) => requireAuth({ allowToken: true, tokenScopes: ['forms:read'] })(fn);
  const formEdit = (fn) => requireAuth({ signCapable: true, allowToken: false })(fn);
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);

  const needRepo = () => {
    if (!repo) throw Object.assign(new Error('Multi-stage forms need a database'), { status: 503, expose: true });
  };

  const stagedForm = (id) => {
    const form = registry.get(id);
    if (!supportsInstances(form.def)) throw Object.assign(new Error(`${id} does not support form instances`), { status: 400, code: 'not_staged', expose: true });
    return form;
  };

  const resolveFormForInstance = async (id, instanceId) => {
    needRepo();
    const instance = await repo.getSubmission(Number(instanceId));
    if (!instance || instance.formId !== id) {
      throw Object.assign(new Error('Instance not found'), { status: 404, code: 'not_found', expose: true });
    }
    const form = await resolveFormVersion({ registry, repo, formId: id, version: instance.formVersion });
    if (!supportsInstances(form.def)) {
      throw Object.assign(new Error(`${id} does not support form instances`), { status: 400, code: 'not_staged', expose: true });
    }
    return form;
  };

  const formInfo = (formId) => {
    try {
      const form = registry.get(formId);
      return { title: form.def.title, stages: supportsInstances(form.def) ? resolveInstanceStages(form.def).stages : [] };
    } catch {
      return { title: formId, stages: [] };
    }
  };

  const toInstanceSummary = (s) => {
    const info = formInfo(s.formId);
    return {
      id: s.id,
      formId: s.formId,
      formTitle: info.title,
      parentSubmissionId: s.parentSubmissionId,
      userId: s.userId,
      tail: s.tail,
      status: s.status,
      serial: s.serial,
      serialStatus: s.serialStatus,
      stageCount: s.stageCount,
      signedCount: s.status === 'draft' ? 0 : s.currentStageIndex,
      currentStageIndex: s.currentStageIndex,
      currentStageId: s.currentStageId,
      currentStageTitle: info.stages[s.currentStageIndex]?.title ?? s.currentStageId,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  };

  const listOpen = async (formId) => {
    needRepo();
    const rows = await repo.listSubmissions({ formId, open: true, limit: 200 });
    return json(200, { instances: rows.map(toInstanceSummary) });
  };

  const isMfaAdmin = (sessionAuth) =>
    (config.auth?.plan === 'solo' || sessionAuth.user.role === 'admin') &&
    Boolean(
      (sessionAuth.user.mfaEnabled && sessionAuth.session?.mfaVerified) ||
        // Solo plan (#72): an administrator without 2FA enrolled has the same admin rights.
        (config.auth?.adminMfaOptional && !sessionAuth.user.mfaEnabled),
    );

  return [
    ['GET', /^\/api\/instances$/, formRead(async ({ url }) => listOpen((url.searchParams.get('formId') || '').trim() || null))],
    [
      'GET',
      new RegExp(`^/api/forms/${FORM}/instances$`),
      formRead(async ({ url }, [id]) => {
        stagedForm(id);
        const availableForChild = (url.searchParams.get('availableForChild') || '').trim() || null;
        if (availableForChild) {
          needRepo();
          const rows = await repo.listSubmissions({ formId: id, excludeWithChildForm: availableForChild, limit: 50 });
          return json(200, { instances: rows.filter((r) => r.status !== 'void').map(toInstanceSummary) });
        }
        return listOpen(id);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/forms/${FORM}/instances$`),
      formEdit(async ({ req, body, ip, auth: sessionAuth }, [id]) => {
        const form = stagedForm(id);
        const { instance } = await createDraft({ form, body, repo, registry, actorUserId: sessionAuth.user.id });
        if (body?.sign !== true) {
          return json(201, await instanceDetail({ form, instanceId: instance.id, repo, registry, logger }));
        }
        if (limitSubmit(ip)) return json(429, { error: 'Too many submissions' });
        const out = await signStage({
          form,
          instanceId: instance.id,
          stageId: resolveInstanceStages(form.def).stages[0].id,
          body,
          config,
          repo,
          registry,
          deliveryService,
          baseUrl: resolveRequestBaseUrl(req, config),
          logger,
          send,
          actorUserId: sessionAuth.user.id,
          actorRole: sessionAuth.user.role,
          soloNoRoles: config.auth?.plan === 'solo',
          signerName: sessionAuth.user.displayName,
          signerEmail: sessionAuth.user.email,
          authService: auth,
          pdfSigner,
        });
        return json(out.status, out.body);
      }),
    ],
    [
      'GET',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}$`),
      formRead(async (_ctx, [id, instanceId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        return json(200, await instanceDetail({ form, instanceId, repo, registry, logger }));
      }),
    ],
    [
      'PATCH',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}$`),
      formEdit(async ({ body, auth: sessionAuth }, [id, instanceId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        await updateDraft({ form, instanceId, body, repo, actorUserId: sessionAuth.user.id });
        return json(200, await instanceDetail({ form, instanceId, repo, registry, logger }));
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}/render$`),
      formEdit(async ({ body }, [id, instanceId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        const out = await renderInstancePreview({ form, instanceId, body, repo, registry });
        return pdf(out.pdf, out.filename);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}/stages/([a-z0-9][a-z0-9_-]*)/sign$`),
      formEdit(async ({ req, body, ip, auth: sessionAuth }, [id, instanceId, stageId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        if (limitSubmit(ip)) return json(429, { error: 'Too many submissions' });
        const out = await signStage({
          form,
          instanceId,
          stageId,
          body,
          config,
          repo,
          registry,
          deliveryService,
          baseUrl: resolveRequestBaseUrl(req, config),
          logger,
          send,
          actorUserId: sessionAuth.user.id,
          actorRole: sessionAuth.user.role,
          soloNoRoles: config.auth?.plan === 'solo',
          signerName: sessionAuth.user.displayName,
          signerEmail: sessionAuth.user.email,
          authService: auth,
          pdfSigner,
        });
        return json(out.status, out.body);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}/stages/([a-z0-9][a-z0-9_-]*)/skip$`),
      formEdit(async ({ req, body, ip, auth: sessionAuth }, [id, instanceId, stageId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        if (limitSubmit(ip)) return json(429, { error: 'Too many submissions' });
        const out = await skipStage({
          form,
          instanceId,
          stageId,
          body,
          repo,
          registry,
          deliveryService,
          baseUrl: resolveRequestBaseUrl(req, config),
          logger,
          actorUserId: sessionAuth.user.id,
          actorRole: sessionAuth.user.role,
          soloNoRoles: config.auth?.plan === 'solo',
          signerName: sessionAuth.user.displayName,
          signerEmail: sessionAuth.user.email,
          authService: auth,
          pdfSigner,
        });
        return json(out.status, out.body);
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/forms/${FORM}/instances/${ID}/discard$`),
      formEdit(async ({ body, auth: sessionAuth }, [id, instanceId]) => {
        const form = await resolveFormForInstance(id, instanceId);
        needRepo();
        const instance = await repo.getSubmission(Number(instanceId));
        if (!instance || instance.formId !== form.def.id) return json(404, { error: 'Instance not found' });
        if (instance.status !== 'draft') {
          return json(409, { error: 'Only an unsigned draft can be discarded; signed forms are voided by an administrator', code: 'not_draft' });
        }
        const creator = instance.userId != null && instance.userId === sessionAuth.user.id;
        if (!creator && !isMfaAdmin(sessionAuth)) {
          return json(403, { error: 'Only the creator or an MFA-verified administrator can discard this draft', code: 'forbidden' });
        }
        const voided = await repo.voidSubmission({ id: instance.id, reason: body?.reason ?? null, voidedBy: sessionAuth.user.id });
        return json(200, { instance: voided });
      }),
    ],
    [
      'POST',
      new RegExp(`^/api/admin/submissions/${ID}/void$`),
      adminHuman(async ({ body, auth: sessionAuth }, [id]) => {
        needRepo();
        const voided = await repo.voidSubmission({ id: Number(id), reason: body?.reason, voidedBy: sessionAuth.user.id });
        return json(200, { submission: voided });
      }),
    ],
  ];
}
