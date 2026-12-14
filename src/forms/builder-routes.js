import { json, pdf, readRaw } from '../http.js';
import { megabytes } from '../storage/repository.js';
import {
  createBlankStagedForm,
  createStagedForm,
  getBuilderForm,
  getBuilderTemplatePdf,
  listBuilderForms,
  MAX_TEMPLATE_BYTES,
  previewBuilderForm,
  replaceFormTemplate,
  saveBuilderForm,
} from './builder-service.js';

/**
 * Admin MFA-gated HTTP routes for the visual PDF field builder (/builder/).
 * Reads, previews, and writes blank templates + form definitions under `forms/<id>/`.
 */
export function builderRoutes({ config, registry = null, repo = null, requireAuth }) {
  const adminHuman = (fn) => requireAuth({ roles: ['admin'], allowToken: false, requireAdminMfa: true })(fn);
  const formsDir = () => registry?.formsDir || config.formsDir;

  async function readTemplateUpload(req) {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_TEMPLATE_BYTES) {
      throw Object.assign(new Error(`Template PDF exceeds ${megabytes(MAX_TEMPLATE_BYTES)} MB limit`), {
        status: 413,
        code: 'too_large',
        expose: true,
      });
    }
    try {
      return await readRaw(req, MAX_TEMPLATE_BYTES);
    } catch (err) {
      if (err.status === 413) {
        err.message = `Template PDF exceeds ${megabytes(MAX_TEMPLATE_BYTES)} MB limit`;
        err.code = 'too_large';
        err.expose = true;
      }
      throw err;
    }
  }

  return [
    [
      'GET',
      /^\/api\/admin\/forms$/,
      adminHuman(async () => {
        if (repo && registry?.syncFromRepo) await registry.syncFromRepo(repo);
        return json(200, { forms: await listBuilderForms({ formsDir: formsDir(), repo }) });
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/forms\/blank$/,
      adminHuman(async ({ body, auth }) => {
        const created = await createBlankStagedForm({
          formsDir: formsDir(),
          id: body?.id || '',
          title: body?.title || '',
          category: body?.category || 'Custom',
          pageSize: body?.pageSize || 'letter',
          orientation: body?.orientation || 'portrait',
          pages: body?.pages ?? 1,
          includeHeader: body?.includeHeader !== false,
          repo,
          actorUserId: auth.user.id,
        });
        return json(201, created);
      }),
    ],
    [
      'POST',
      /^\/api\/admin\/forms$/,
      adminHuman(async ({ req, url, auth }) => {
        const bytes = await readTemplateUpload(req);
        const id = url.searchParams.get('id') || '';
        const title = url.searchParams.get('title') || '';
        const category = url.searchParams.get('category') || 'Custom';
        const created = await createStagedForm({
          formsDir: formsDir(),
          id,
          title,
          category,
          bytes,
          repo,
          actorUserId: auth.user.id,
        });
        return json(201, created);
      }),
      { raw: true },
    ],
    [
      'GET',
      /^\/api\/admin\/forms\/([^/]+)\/template\.pdf$/,
      adminHuman(async (_ctx, [rawId]) => {
        const { bytes, filename } = await getBuilderTemplatePdf({
          formsDir: formsDir(),
          id: decodeURIComponent(rawId),
          repo,
        });
        return pdf(bytes, filename);
      }),
    ],
    [
      'PUT',
      /^\/api\/admin\/forms\/([^/]+)\/template\.pdf$/,
      adminHuman(async ({ req, auth }, [rawId]) => {
        const bytes = await readTemplateUpload(req);
        const updated = await replaceFormTemplate({
          formsDir: formsDir(),
          registry,
          id: decodeURIComponent(rawId),
          bytes,
          repo,
          actorUserId: auth.user.id,
        });
        return json(200, updated);
      }),
      { raw: true },
    ],
    [
      'POST',
      /^\/api\/admin\/forms\/([^/]+)\/preview$/,
      adminHuman(async ({ body }, [rawId]) => {
        const out = await previewBuilderForm({
          formsDir: formsDir(),
          id: decodeURIComponent(rawId),
          def: body?.def ?? body,
          values: body?.values || {},
          repo,
        });
        return pdf(out.pdf, out.filename);
      }),
    ],
    [
      'GET',
      /^\/api\/admin\/forms\/([^/]+)$/,
      adminHuman(async (_ctx, [rawId]) =>
        json(200, await getBuilderForm({ formsDir: formsDir(), id: decodeURIComponent(rawId), repo })),
      ),
    ],
    [
      'PUT',
      /^\/api\/admin\/forms\/([^/]+)$/,
      adminHuman(async ({ body, auth }, [rawId]) =>
        json(
          200,
          await saveBuilderForm({
            formsDir: formsDir(),
            registry,
            id: decodeURIComponent(rawId),
            def: body?.def ?? body,
            activate: typeof body?.activate === 'boolean' ? body.activate : null,
            repo,
            actorUserId: auth.user.id,
          }),
        ),
      ),
    ],
  ];
}
