import {
  copyAgentFormToDraft,
  getAgentFormVersions,
  previewAgentForm,
  publishAgentForm,
  setAgentFormGuestSigning,
  unpublishAgentForm,
  upsertAgentFormDraft,
} from '../forms/agent-forms-service.js';
import { getOrgTimeZoneSettings } from '../forms/org-settings.js';
import { clampInt, resolveFormTitle, searchRecords, toRecordSummary, verifyRecordIntegrity } from '../records/query.js';
import { sha256 } from '../storage/repository.js';
import { verifySubmissionStageChain } from '../storage/stage-chain.js';
import { readOnlyMcpRepo } from './readonly-repo.js';

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
export const MCP_DEFAULT_PROTOCOL_VERSION = '2025-03-26';
export const MCP_READ_SCOPES = Object.freeze(['records:read', 'forms:read', 'batch:read', 'bot:read']);
export const MCP_WRITE_SCOPES = Object.freeze(['forms:write']);
export const MCP_ALLOWED_SCOPES = Object.freeze([...MCP_READ_SCOPES, ...MCP_WRITE_SCOPES]);

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const FORM_WRITE_ANNOTATIONS = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const FORMS_ANY_SCOPES = Object.freeze(['forms:read', 'forms:write']);

const BATCH_READ_SCOPES = Object.freeze(['batch:read', 'bot:read']);
const OPEN_BATCH_STATUSES = ['pending', 'signing', 'skipped'];
const MAX_INLINE_PDF_BYTES = 15 * 1_048_576;

const batchSummary = (b) => ({
  batchId: b.id,
  kind: b.kind,
  name: b.name ?? null,
  serialEnabled: b.serialEnabled !== false,
  serialScope: b.serialScope,
  timezone: b.timezone,
  placement: b.placement ?? null,
  createdAt: b.createdAt,
  updatedAt: b.updatedAt,
  completedAt: b.completedAt ?? null,
  signerName: b.signerName,
  counts: b.counts,
});

const batchDocSummary = (d) => ({
  documentId: d.id,
  position: d.position,
  filename: d.filename,
  pageCount: d.pageCount,
  status: d.status,
  placement: d.placement ?? null,
  originalSha256: d.originalSha256,
  claimedAt: d.claimedAt,
  signedAt: d.signedAt,
  serial: d.serial,
  signedSha256: d.signedSha256,
  hasError: Boolean(d.lastError),
});

class RpcError extends Error {
  constructor(code, message, data = undefined) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const hasAnyScope = (principal, needed) => needed.some((s) => principal.scopes.includes(s));
const isAdminPrincipal = (principal) => principal?.type === 'forms_agent_token' || principal?.user?.role === 'admin';
const canAuthorForms = (principal) => hasAnyScope(principal, MCP_WRITE_SCOPES) && isAdminPrincipal(principal);

/**
 * Pure JSON-RPC 2.0 + MCP Streamable HTTP server exposing read-only query,
 * verification, and PDF retrieval tools, plus scoped form-authoring tools
 * (`forms:write`) sharing the agent forms service. Signing and record writes
 * remain strictly disabled by design.
 */
export function createMcpServer({ repo, registry, config = {}, version = 'unknown' }) {
  const ro = readOnlyMcpRepo(repo);
  const formsDir = () => registry?.formsDir || config.formsDir;

  const safeAudit = async (entry) => {
    if (!ro) return;
    try {
      await ro.appendAudit(entry);
    } catch {
      // Never leak storage internals or fail a valid read audit silently into 500 if unnecessary.
    }
  };

  const principalMeta = (principal) => ({
    via: principal.type === 'forms_agent_token' ? 'forms_agent_token' : 'mcp',
    tokenId: principal.apiToken?.id ?? null,
    tokenPrefix: principal.apiToken?.tokenPrefix ?? null,
  });

  const requireDb = () => {
    if (!ro) throw new RpcError(-32002, 'Database repository is not configured on this server');
  };

  const formSummary = (f) => ({
    id: f.id,
    title: f.title,
    description: f.description,
    version: f.version,
    fieldCount: f.fieldCount,
    stageCount: f.stageCount,
    active: f.active,
    drafts: f.drafts,
    link: f.link,
  });

  const formDetail = (id) => {
    let entry;
    try {
      entry = registry.get(id);
    } catch {
      throw new RpcError(-32602, `Unknown form "${id}"`);
    }
    const { def, templateSha256 } = entry;
    return {
      id: def.id,
      title: def.title,
      description: def.description || '',
      version: def.version,
      active: registry.isActive(id),
      templateSha256,
      serial: def.serial || null,
      stages: def.stages || null,
      linkedForms: registry.linkedChildren(id),
      fields: (def.fields || []).map((field) => ({
        name: field.name,
        label: field.label || field.name,
        type: field.type,
        widget: field.widget,
        required: Boolean(field.required),
        ...(field.options ? { options: field.options } : {}),
        ...(field.stage ? { stage: field.stage } : {}),
        ...(field.formula ? { formula: field.formula } : {}),
      })),
    };
  };

  const getRecordDetail = async (id) => {
    requireDb();
    const recordId = Number(id);
    if (!Number.isInteger(recordId) || recordId <= 0) {
      throw new RpcError(-32602, 'recordId must be a positive integer');
    }
    const record = await ro.getSubmission(recordId);
    if (!record) throw new RpcError(-32001, `Record ${recordId} not found`);
    const [audit, stages, parentRaw, linkedRaw] = await Promise.all([
      ro.listAudit({ entityType: 'submission', entityId: record.id, limit: 100 }),
      ro.listSubmissionSignatures(record.id),
      record.parentSubmissionId != null ? ro.getSubmission(record.parentSubmissionId) : null,
      ro.listLinkedSubmissions(record.id),
    ]);
    const toLinked = (s) =>
      s && {
        id: s.id,
        formId: s.formId,
        formTitle: resolveFormTitle(registry, s.formId),
        tail: s.tail,
        status: s.status,
        serial: s.serial,
        serialStatus: s.serialStatus,
        signerName: s.signerName,
        signedAt: s.signedAt,
        hasPdf: s.hasPdf,
      };
    return {
      record: { ...record, formTitle: resolveFormTitle(registry, record.formId) },
      audit,
      stages,
      stageVerification: verifySubmissionStageChain(record, stages),
      parent: toLinked(parentRaw),
      linked: linkedRaw.map(toLinked),
    };
  };

  const tools = [
    {
      name: 'workspace_summary',
      title: 'Workspace Summary',
      description: 'Inspect server readiness, active forms count, allowed scopes, and non-sensitive workspace capabilities.',
      neededScopes: MCP_ALLOWED_SCOPES,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formCount: out.activeFormCount }),
      handler: async (_args, principal) => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        const forms = registry.list({ includeInactive: false });
        const tzSettings = await getOrgTimeZoneSettings(repo, { fallbackTimeZone: config.batch?.defaultTimeZone || null });
        const summary = {
          ok: true,
          version,
          db: ro ? ro.dialect : 'none',
          dryRun: Boolean(config.dryRun),
          scopes: principal.scopes,
          signingAuthority: false,
          activeFormCount: forms.length,
          defaultTimeZone: tzSettings.effectiveTimeZone,
        };
        if (hasAnyScope(principal, FORMS_ANY_SCOPES)) {
          summary.forms = forms.map((f) => ({ id: f.id, title: f.title, version: f.version }));
        }
        if (ro && hasAnyScope(principal, BATCH_READ_SCOPES)) {
          const batches = await ro.listBatches({ limit: 50 });
          summary.openBatches = batches.filter((b) => OPEN_BATCH_STATUSES.some((s) => b.counts[s] > 0)).length;
        }
        return summary;
      },
    },
    {
      name: 'list_forms',
      title: 'List Forms',
      description: 'List active (or all) form definitions available in this Ready 4 Forms workspace.',
      neededScopes: FORMS_ANY_SCOPES,
      inputSchema: {
        type: 'object',
        properties: {
          includeInactive: { type: 'boolean', description: 'Include deactivated or staged vault forms (default false).' },
        },
        additionalProperties: false,
      },
      auditSummary: (out) => ({ count: out.forms.length }),
      handler: async (args) => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        const forms = registry.list({ includeInactive: Boolean(args.includeInactive) }).map(formSummary);
        return { forms };
      },
    },
    {
      name: 'get_form',
      title: 'Get Form Schema',
      description: 'Return field schema, stages, serial configuration, and template SHA-256 for one form ID.',
      neededScopes: FORMS_ANY_SCOPES,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Form identifier slug, e.g. tech-log-form1.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.form.id }),
      handler: async (args) => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        const formId = String(args.formId || '').trim();
        if (!formId) throw new RpcError(-32602, 'formId is required');
        return { form: formDetail(formId) };
      },
    },
    {
      name: 'search_records',
      title: 'Search Signed Form Records',
      description: 'Search and filter signed or open form records by formId, date range, tail/scope, serial, signer, or structured field values.',
      neededScopes: ['records:read'],
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Filter by form ID (e.g. tech-log-form1).' },
          tail: { type: 'string', description: 'Case-insensitive tail or unit identifier filter.' },
          status: { type: 'string', enum: ['draft', 'in_progress', 'submitted', 'emailed', 'void'] },
          serial: { type: 'string', description: 'Substring match against formatted serial number.' },
          signer: { type: 'string', description: 'Case-insensitive substring match against signer name.' },
          from: { type: 'string', description: 'Inclusive start date (YYYY-MM-DD or ISO-8601).' },
          to: { type: 'string', description: 'Inclusive end date (YYYY-MM-DD or ISO-8601).' },
          field: { type: 'string', description: 'Exact structured data field name to match (within submission.data).' },
          fieldValue: { type: 'string', description: 'Case-insensitive value required for `field`.' },
          q: { type: 'string', description: 'Substring query across tail, serial, signer, formId, and structured field values.' },
          includeData: { type: 'boolean', description: 'Include structured `data` field values per record (default true).' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Max records to return (default 25, max 100).' },
          offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0).' },
        },
        additionalProperties: false,
      },
      auditSummary: (out) => ({ count: out.records.length }),
      handler: async (args) => {
        requireDb();
        try {
          const includeData = args.includeData === undefined ? true : Boolean(args.includeData);
          const { records } = await searchRecords({
            repo: ro,
            registry,
            filters: args,
            includeData,
            maxLimit: 100,
            defaultLimit: 25,
          });
          return { records, count: records.length };
        } catch (err) {
          if (err.status === 400) throw new RpcError(-32602, err.message);
          throw err;
        }
      },
    },
    {
      name: 'get_record',
      title: 'Get Record Detail',
      description: 'Fetch complete structured JSON data, serial metadata, stage signature chain, linked forms, and audit trail for one submission ID.',
      neededScopes: ['records:read'],
      inputSchema: {
        type: 'object',
        properties: {
          recordId: { type: 'integer', minimum: 1, description: 'Numeric submission record ID.' },
        },
        required: ['recordId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ recordId: out.record.id, formId: out.record.formId }),
      handler: async (args) => getRecordDetail(args.recordId),
    },
    {
      name: 'verify_record_pdf',
      title: 'Verify Record SHA-256 & Stage Chain',
      description: 'Verify retained final/stage PDF SHA-256 digests and tamper-evident stage signature hash chains for one submission record.',
      neededScopes: ['records:read'],
      inputSchema: {
        type: 'object',
        properties: {
          recordId: { type: 'integer', minimum: 1, description: 'Numeric submission record ID.' },
        },
        required: ['recordId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ recordId: out.recordId, ok: out.ok, pdfIntegrityOk: out.pdfIntegrityOk }),
      handler: async (args) => {
        requireDb();
        const recordId = Number(args.recordId);
        if (!Number.isInteger(recordId) || recordId <= 0) {
          throw new RpcError(-32602, 'recordId must be a positive integer');
        }
        const report = await verifyRecordIntegrity({ repo: ro, recordId });
        if (!report) throw new RpcError(-32001, `Record ${recordId} not found`);
        return report;
      },
    },
    {
      name: 'get_record_pdf',
      title: 'Fetch Verified Signed PDF',
      description: 'Integrity-check and retrieve a retained signed PDF (base64 + SHA-256) for a submission or specific stage.',
      neededScopes: ['records:read'],
      inputSchema: {
        type: 'object',
        properties: {
          recordId: { type: 'integer', minimum: 1, description: 'Numeric submission record ID.' },
          stageIndex: { type: 'integer', minimum: 0, description: 'Optional multi-stage index to fetch that stage PDF instead of final.' },
        },
        required: ['recordId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ recordId: out.recordId, stageIndex: out.stageIndex ?? null, byteLength: out.byteLength }),
      handler: async (args, principal) => {
        requireDb();
        const recordId = Number(args.recordId);
        if (!Number.isInteger(recordId) || recordId <= 0) {
          throw new RpcError(-32602, 'recordId must be a positive integer');
        }
        const record = await ro.getSubmission(recordId);
        if (!record) throw new RpcError(-32001, `Record ${recordId} not found`);

        if (args.stageIndex !== undefined && args.stageIndex !== null) {
          const idx = Number(args.stageIndex);
          if (!Number.isInteger(idx) || idx < 0) throw new RpcError(-32602, 'stageIndex must be a non-negative integer');
          const stages = await ro.listSubmissionSignatures(record.id);
          const stage = stages.find((x) => x.stageIndex === idx);
          if (!stage) throw new RpcError(-32001, `Stage ${idx} not found on record ${recordId}`);
          const bytes = await ro.getSubmissionStagePdf(record.id, stage.stageIndex);
          if (!bytes) throw new RpcError(-32001, `No retained PDF for record ${recordId} stage ${idx}`);
          if (sha256(bytes) !== stage.pdfSha256) {
            throw new RpcError(-32002, 'Stored stage PDF failed SHA-256 integrity check');
          }
          if (bytes.length > MAX_INLINE_PDF_BYTES) {
            throw new RpcError(-32002, 'PDF exceeds inline MCP transfer cap; use REST download endpoint');
          }
          await safeAudit({
            actorUserId: principal.user.id,
            action: 'record.stage_pdf.download',
            entityType: 'submission',
            entityId: record.id,
            details: {
              formId: record.formId,
              stageId: stage.stageId,
              stageIndex: stage.stageIndex,
              pdfSha256: stage.pdfSha256,
              ...(record.serial ? { serial: record.serial } : {}),
              via: 'mcp',
            },
          });
          const safeSerial = record.serial ? `-${record.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
          return {
            recordId: record.id,
            stageIndex: stage.stageIndex,
            stageId: stage.stageId,
            filename: `${record.formId}${safeSerial}-record-${record.id}-${stage.stageId}.pdf`,
            contentType: 'application/pdf',
            byteLength: bytes.length,
            pdfSha256: stage.pdfSha256,
            downloadPath: `/api/records/${record.id}/stages/${stage.stageIndex}/pdf`,
            pdfBase64: Buffer.from(bytes).toString('base64'),
          };
        }

        const bytes = await ro.getSubmissionPdf(record.id);
        if (!bytes) throw new RpcError(-32001, `No retained PDF for record ${recordId}`);
        const computedSha = sha256(bytes);
        if (record.pdfSha256 && computedSha !== record.pdfSha256) {
          throw new RpcError(-32002, 'Stored PDF failed SHA-256 integrity check');
        }
        if (bytes.length > MAX_INLINE_PDF_BYTES) {
          throw new RpcError(-32002, 'PDF exceeds inline MCP transfer cap; use REST download endpoint');
        }
        await safeAudit({
          actorUserId: principal.user.id,
          action: 'record.pdf.download',
          entityType: 'submission',
          entityId: record.id,
          details: {
            formId: record.formId,
            pdfSha256: record.pdfSha256 || computedSha,
            ...(record.serial ? { serial: record.serial } : {}),
            via: 'mcp',
          },
        });
        const safeSerial = record.serial ? `-${record.serial.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        const safeTail = record.tail ? `-${record.tail.replace(/[^A-Za-z0-9._-]+/g, '-')}` : '';
        return {
          recordId: record.id,
          stageIndex: null,
          filename: `${record.formId}${safeTail}${safeSerial}-record-${record.id}.pdf`,
          contentType: 'application/pdf',
          byteLength: bytes.length,
          pdfSha256: record.pdfSha256 || computedSha,
          downloadPath: `/api/records/${record.id}/pdf`,
          pdfBase64: Buffer.from(bytes).toString('base64'),
        };
      },
    },
    {
      name: 'list_batches',
      title: 'List Signing Batches',
      description: 'List PDF batch-signing queues with per-status document counts and completion metadata.',
      neededScopes: BATCH_READ_SCOPES,
      inputSchema: {
        type: 'object',
        properties: {
          openOnly: { type: 'boolean', description: 'Return only batches that still have pending, signing, or skipped documents.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Max batches to return (default 25, max 50).' },
        },
        additionalProperties: false,
      },
      auditSummary: (out) => ({ count: out.batches.length }),
      handler: async (args) => {
        requireDb();
        const limit = clampInt(args.limit, 25, 1, 50);
        const rows = await ro.listBatches({ limit });
        const filtered = args.openOnly ? rows.filter((b) => OPEN_BATCH_STATUSES.some((s) => b.counts[s] > 0)) : rows;
        return { batches: filtered.map(batchSummary) };
      },
    },
    {
      name: 'get_batch',
      title: 'Get Batch Detail',
      description: 'Inspect one PDF batch and document status/serial metadata (excludes raw PDF bytes and signatures).',
      neededScopes: BATCH_READ_SCOPES,
      inputSchema: {
        type: 'object',
        properties: {
          batchId: { type: 'integer', minimum: 1, description: 'Numeric batch ID.' },
        },
        required: ['batchId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ batchId: out.batch.batchId, documentCount: out.documents.length }),
      handler: async (args) => {
        requireDb();
        const batchId = Number(args.batchId);
        if (!Number.isInteger(batchId) || batchId <= 0) {
          throw new RpcError(-32602, 'batchId must be a positive integer');
        }
        const batch = await ro.getBatch(batchId);
        if (!batch) throw new RpcError(-32001, `Batch ${batchId} not found`);
        const docs = await ro.listBatchDocuments(batch.id);
        return { batch: batchSummary(batch), documents: docs.map(batchDocSummary) };
      },
    },
    {
      name: 'upsert_form_draft',
      title: 'Create or Update Inactive Form Draft',
      description:
        'Idempotently create or update an inactive custom form draft from a form definition (`def`) and either `templatePdfBase64` or `blankTemplate`. Active forms reject changes (`form_active_readonly`); copy to a draft first.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: FORM_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Lowercase slug ID (e.g. service-agreement).' },
          def: { type: 'object', description: 'Complete Ready 4 Forms definition object (`title`, `sections`, `fields`, optional `signing`, optional `serial`).' },
          templatePdfBase64: { type: 'string', description: 'Optional base64-encoded PDF template bytes.' },
          blankTemplate: {
            type: 'object',
            description: 'Optional blank PDF generator options when creating a form without templatePdfBase64 (`pageSize`, `orientation`, `pages`, `title`, `includeHeader`).',
          },
          category: { type: 'string', description: 'Optional Vault category label (max 40 chars).' },
        },
        required: ['formId', 'def'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.id, created: out.created, changed: out.changed }),
      handler: async (args, principal) => {
        const out = await upsertAgentFormDraft({
          formsDir: formsDir(),
          registry,
          repo,
          id: args.formId,
          def: args.def,
          templatePdfBase64: args.templatePdfBase64 ?? null,
          blankTemplate: args.blankTemplate ?? null,
          category: args.category ?? null,
          actorUserId: principal.user?.id ?? null,
          auditDetails: { ...principalMeta(principal), via: principal.type === 'forms_agent_token' ? 'forms_agent_token' : 'mcp' },
        });
        const { status: _s, ...rest } = out;
        return rest;
      },
    },
    {
      name: 'copy_form_to_draft',
      title: 'Copy Active or Retired Form to Draft',
      description: 'Copy an active form (or a specific historical `version`) into an editable inactive draft in the Forms Vault.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: FORM_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Source form ID to copy.' },
          version: { type: 'integer', minimum: 1, description: 'Optional historical version number to copy from.' },
          draftId: { type: 'string', description: 'Optional explicit slug for the new draft (reuses idempotently if already copied from the same source).' },
          title: { type: 'string', description: 'Optional override display title for the draft.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ draftId: out.draftId, sourceFormId: out.copiedFromFormId, created: out.created }),
      handler: async (args, principal) => {
        const out = await copyAgentFormToDraft({
          formsDir: formsDir(),
          registry,
          repo,
          sourceFormId: args.formId,
          sourceVersion: args.version ?? null,
          draftId: args.draftId ?? null,
          title: args.title ?? null,
          actorUserId: principal.user?.id ?? null,
          auditDetails: { ...principalMeta(principal), via: principal.type === 'forms_agent_token' ? 'forms_agent_token' : 'mcp' },
        });
        const { status: _s, ...rest } = out;
        return rest;
      },
    },
    {
      name: 'publish_form',
      title: 'Publish Form (New or Replace Existing)',
      description:
        'Publish an inactive draft either as a standalone active form (`mode: "new"`) or by replacing an existing form (`mode: "replace"`, `replaceFormId`), retiring the prior version cleanly.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: FORM_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Inactive draft form ID to publish.' },
          mode: { type: 'string', enum: ['new', 'replace'], description: 'Publish as a new form or replace an existing form.' },
          replaceFormId: { type: 'string', description: 'Required when mode is "replace": target form ID to advance to v(N+1).' },
          includeParent: { type: 'boolean', description: 'Activate inactive linked parent form too when required.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.form?.id, mode: out.mode, version: out.version }),
      handler: async (args, principal) =>
        publishAgentForm({
          formsDir: formsDir(),
          registry,
          repo,
          formId: args.formId,
          mode: args.mode || 'new',
          replaceFormId: args.replaceFormId ?? null,
          includeParent: Boolean(args.includeParent),
          actorUserId: principal.user?.id ?? null,
          auditDetails: { ...principalMeta(principal), via: principal.type === 'forms_agent_token' ? 'forms_agent_token' : 'mcp' },
        }),
    },
    {
      name: 'unpublish_form',
      title: 'Unpublish Active Form',
      description: 'Deactivate an active form in the Forms Vault without deleting existing records or versions.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: FORM_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Active form ID to deactivate.' },
          cascade: { type: 'boolean', description: 'Also deactivate active linked child forms.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.form?.id, changed: out.changed }),
      handler: async (args, principal) =>
        unpublishAgentForm({
          registry,
          repo,
          formId: args.formId,
          cascade: Boolean(args.cascade),
          actorUserId: principal.user?.id ?? null,
        }),
    },
    {
      name: 'set_form_guest_signing',
      title: 'Configure Form Guest Signing Links',
      description: 'Enable or disable single-use external guest signing links for a single-stage form.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: FORM_WRITE_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Target single-stage form ID.' },
          enabled: { type: 'boolean', description: 'True to allow single-use guest signing links; false to disable.' },
        },
        required: ['formId', 'enabled'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.form?.id, guestSigningEnabled: out.guestSigningEnabled }),
      handler: async (args, principal) =>
        setAgentFormGuestSigning({
          registry,
          repo,
          formId: args.formId,
          enabled: args.enabled,
          actorUserId: principal.user?.id ?? null,
        }),
    },
    {
      name: 'list_form_versions',
      title: 'List Form Version History',
      description: 'Inspect published/retired version history and record counts per version for a form.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Target form ID.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ formId: out.formId, count: out.versions?.length || 0 }),
      handler: async (args) => getAgentFormVersions({ registry, repo, id: args.formId }),
    },
    {
      name: 'preview_form_pdf',
      title: 'Render Sample Preview PDF',
      description: 'Render a sample-filled DRAFT PDF to verify overlay field alignment before publishing.',
      neededScopes: MCP_WRITE_SCOPES,
      requireAdminOwner: true,
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: 'object',
        properties: {
          formId: { type: 'string', description: 'Form ID (must already have its template PDF stored).' },
          def: { type: 'object', description: 'Optional unsaved definition to preview instead of the stored draft.' },
          values: { type: 'object', description: 'Optional sample values override.' },
        },
        required: ['formId'],
        additionalProperties: false,
      },
      auditSummary: (out) => ({ filename: out.filename, byteLength: out.byteLength }),
      handler: async (args) => {
        const out = await previewAgentForm({
          formsDir: formsDir(),
          registry,
          repo,
          id: args.formId,
          def: args.def ?? null,
          values: args.values || {},
        });
        if (out.pdf.length > MAX_INLINE_PDF_BYTES) {
          throw new RpcError(-32002, 'Preview PDF exceeds inline MCP transfer cap; use REST preview endpoint');
        }
        return {
          filename: out.filename,
          contentType: 'application/pdf',
          byteLength: out.pdf.length,
          pdfSha256: sha256(out.pdf),
          warnings: out.warnings,
          pdfBase64: Buffer.from(out.pdf).toString('base64'),
        };
      },
    },
  ];

  const toolByName = new Map(tools.map((t) => [t.name, t]));

  const visibleTools = (principal) =>
    tools
      .filter((t) => hasAnyScope(principal, t.neededScopes) && (!t.requireAdminOwner || isAdminPrincipal(principal)))
      .map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations || READ_ONLY_ANNOTATIONS,
      }));

  const visibleResources = (principal) => {
    const out = [];
    if (hasAnyScope(principal, FORMS_ANY_SCOPES)) {
      out.push({ uri: 'r4f://forms', name: 'forms', description: 'Active Ready 4 Forms form definitions', mimeType: 'application/json' });
    }
    if (ro && hasAnyScope(principal, ['records:read'])) {
      out.push({ uri: 'r4f://records', name: 'records', description: 'Recent form submission records', mimeType: 'application/json' });
    }
    if (ro && hasAnyScope(principal, BATCH_READ_SCOPES)) {
      out.push({ uri: 'r4f://batches', name: 'batches', description: 'Recent batch signing queues', mimeType: 'application/json' });
    }
    return out;
  };

  const visibleResourceTemplates = (principal) => {
    const out = [];
    if (hasAnyScope(principal, FORMS_ANY_SCOPES)) {
      out.push({
        uriTemplate: 'r4f://forms/{formId}',
        name: 'form-schema',
        description: 'Structured field schema and serial config for one form',
        mimeType: 'application/json',
      });
    }
    if (ro && hasAnyScope(principal, ['records:read'])) {
      out.push({
        uriTemplate: 'r4f://records/{recordId}',
        name: 'record-detail',
        description: 'Structured record detail, stage chain, and audit log',
        mimeType: 'application/json',
      });
    }
    if (ro && hasAnyScope(principal, BATCH_READ_SCOPES)) {
      out.push({
        uriTemplate: 'r4f://batches/{batchId}',
        name: 'batch-detail',
        description: 'Batch status and document serial metadata',
        mimeType: 'application/json',
      });
    }
    return out;
  };

  const readResourceUri = async (uri, principal) => {
    const clean = String(uri || '').trim();
    if (!clean) throw new RpcError(-32602, 'Resource uri is required');

    const checkScope = async (needed) => {
      if (!hasAnyScope(principal, needed)) {
        await safeAudit({
          actorUserId: principal.user?.id ?? null,
          action: 'mcp.resource_read',
          entityType: principal.apiToken ? 'api_token' : 'forms_agent',
          entityId: principalMeta(principal).tokenId,
          details: { ...principalMeta(principal), uri: clean, ok: false, reason: 'insufficient_scope' },
        });
        throw new RpcError(-32003, `This token lacks required scope (${needed.join(' or ')}) for ${clean}`);
      }
    };

    let payload;
    if (clean === 'r4f://forms') {
      await checkScope(FORMS_ANY_SCOPES);
      if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
      payload = { forms: registry.list({ includeInactive: false }).map(formSummary) };
    } else if (clean.startsWith('r4f://forms/')) {
      await checkScope(FORMS_ANY_SCOPES);
      if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
      const formId = decodeURIComponent(clean.slice('r4f://forms/'.length));
      payload = { form: formDetail(formId) };
    } else if (clean === 'r4f://records') {
      await checkScope(['records:read']);
      requireDb();
      payload = await searchRecords({ repo: ro, registry, includeData: true, filters: { limit: 25 }, maxLimit: 100 });
    } else if (/^r4f:\/\/records\/(\d+)$/.test(clean)) {
      await checkScope(['records:read']);
      const id = Number(/^r4f:\/\/records\/(\d+)$/.exec(clean)[1]);
      payload = await getRecordDetail(id);
    } else if (clean === 'r4f://batches') {
      await checkScope(BATCH_READ_SCOPES);
      requireDb();
      const rows = await ro.listBatches({ limit: 25 });
      payload = { batches: rows.map(batchSummary) };
    } else if (/^r4f:\/\/batches\/(\d+)$/.test(clean)) {
      await checkScope(BATCH_READ_SCOPES);
      requireDb();
      const id = Number(/^r4f:\/\/batches\/(\d+)$/.exec(clean)[1]);
      const batch = await ro.getBatch(id);
      if (!batch) throw new RpcError(-32001, `Batch ${id} not found`);
      const docs = await ro.listBatchDocuments(batch.id);
      payload = { batch: batchSummary(batch), documents: docs.map(batchDocSummary) };
    } else {
      throw new RpcError(-32602, `Unknown resource URI "${clean}"`);
    }

    await safeAudit({
      actorUserId: principal.user?.id ?? null,
      action: 'mcp.resource_read',
      entityType: principal.apiToken ? 'api_token' : 'forms_agent',
      entityId: principalMeta(principal).tokenId,
      details: { ...principalMeta(principal), uri: clean, ok: true },
    });

    return {
      contents: [
        {
          uri: clean,
          mimeType: 'application/json',
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  };

  async function handleMessage(msg, principal) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        notification: false,
        protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
        response: { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } },
      };
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const id = msg.id ?? null;
    const params = msg.params === undefined ? {} : msg.params;
    if (params === null || typeof params !== 'object' || Array.isArray(params)) {
      if (isNotification) return { notification: true, protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION };
      return {
        notification: false,
        protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION,
        response: { jsonrpc: '2.0', id, error: { code: -32602, message: 'params must be an object' } },
      };
    }

    if (msg.method === 'notifications/initialized' || msg.method.startsWith('notifications/')) {
      return { notification: true, protocolVersion: MCP_DEFAULT_PROTOCOL_VERSION };
    }

    let protocolVersion = MCP_DEFAULT_PROTOCOL_VERSION;
    try {
      let result;
      switch (msg.method) {
        case 'initialize': {
          const requested = String(params.protocolVersion || '');
          protocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_DEFAULT_PROTOCOL_VERSION;
          const authoringEnabled = canAuthorForms(principal);
          result = {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: 'ready-for-forms',
              title: authoringEnabled ? 'Ready 4 Forms' : 'Ready 4 Forms (Read-Only)',
              version,
            },
            instructions: authoringEnabled
              ? 'Ready 4 Forms MCP server. Supports scoped form authoring (create/update inactive drafts, copy active/retired forms to draft, preview PDFs, publish/unpublish, configure guest signing, inspect version history) plus any granted read-only scopes. Active forms are read-only; copy to draft and publish with mode="replace". Electronic signing and record voiding remain disabled by design.'
              : 'Read-only Ready 4 Forms MCP server. Query structured form submissions, verify PDF SHA-256 hashes and stage signature chains, inspect form schemas, and check batch status. Signing and mutations are disabled by design.',
          };
          break;
        }
        case 'ping': {
          result = {};
          break;
        }
        case 'tools/list': {
          result = { tools: visibleTools(principal) };
          break;
        }
        case 'tools/call': {
          const toolName = String(params.name || '').trim();
          const tool = toolByName.get(toolName);
          if (!tool) throw new RpcError(-32602, `Unknown tool "${toolName}"`);
          if (!hasAnyScope(principal, tool.neededScopes) || (tool.requireAdminOwner && !isAdminPrincipal(principal))) {
            const denyReason = !hasAnyScope(principal, tool.neededScopes) ? 'insufficient_scope' : 'admin_required';
            await safeAudit({
              actorUserId: principal.user?.id ?? null,
              action: 'mcp.tool_call',
              entityType: principal.apiToken ? 'api_token' : 'forms_agent',
              entityId: principalMeta(principal).tokenId,
              details: { ...principalMeta(principal), tool: toolName, ok: false, reason: denyReason },
            });
            result = {
              isError: true,
              content: [
                {
                  type: 'text',
                  text:
                    denyReason === 'admin_required'
                      ? `Forbidden: ${toolName} requires an administrator-owned token.`
                      : `Forbidden: token lacks required scope (${tool.neededScopes.join(' or ')}) for ${toolName}.`,
                },
              ],
            };
            break;
          }
          const args = params.arguments === undefined ? {} : params.arguments;
          if (!args || typeof args !== 'object' || Array.isArray(args)) {
            throw new RpcError(-32602, 'Tool arguments must be an object');
          }
          let out;
          try {
            out = await tool.handler(args, principal);
          } catch (err) {
            if (err instanceof RpcError) throw err;
            if (err?.expose || (err?.status >= 400 && err?.status < 500)) {
              await safeAudit({
                actorUserId: principal.user?.id ?? null,
                action: 'mcp.tool_call',
                entityType: principal.apiToken ? 'api_token' : 'forms_agent',
                entityId: principalMeta(principal).tokenId,
                details: { ...principalMeta(principal), tool: toolName, ok: false, code: err.code || 'invalid_request' },
              });
              const errPayload = { ok: false, error: err.message, code: err.code || 'invalid_request' };
              result = {
                isError: true,
                content: [{ type: 'text', text: err.message }],
                structuredContent: errPayload,
              };
              break;
            }
            throw err;
          }
          await safeAudit({
            actorUserId: principal.user?.id ?? null,
            action: 'mcp.tool_call',
            entityType: principal.apiToken ? 'api_token' : 'forms_agent',
            entityId: principalMeta(principal).tokenId,
            details: { ...principalMeta(principal), tool: toolName, ok: true, ...(tool.auditSummary?.(out) || {}) },
          });
          result = {
            content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          };
          break;
        }
        case 'resources/list': {
          result = { resources: visibleResources(principal) };
          break;
        }
        case 'resources/templates/list': {
          result = { resourceTemplates: visibleResourceTemplates(principal) };
          break;
        }
        case 'resources/read': {
          result = await readResourceUri(params.uri, principal);
          break;
        }
        default:
          throw new RpcError(-32601, `Method not found: ${msg.method}`);
      }

      if (isNotification) return { notification: true, protocolVersion };
      return {
        notification: false,
        protocolVersion,
        response: { jsonrpc: '2.0', id, result },
      };
    } catch (err) {
      if (isNotification) return { notification: true, protocolVersion };
      const code = err instanceof RpcError ? err.code : -32603;
      const message = err instanceof RpcError ? err.message : 'Internal MCP error';
      return {
        notification: false,
        protocolVersion,
        response: { jsonrpc: '2.0', id, error: { code, message } },
      };
    }
  }

  return { handleMessage };
}
