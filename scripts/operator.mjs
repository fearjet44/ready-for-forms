// Audited out-of-band operator CLI (never exposed over HTTP):
//   npm run operator -- reset-mfa   <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- demote      <email> <reason (>= 10 chars)> [--role pilot]
//   npm run operator -- promote     <email> <reason (>= 10 chars)>
//   npm run operator -- resend-welcome [--email <email>] [--name <name>] [--reason <text>]
//   npm run operator -- import-form --def <form.json> --pdf <template.pdf> [--id <slug>] [--category <name>] [--replace] [--activate] [--reason <text>]
//   npm run operator -- forms list
//   npm run operator -- forms get <id>
//   npm run operator -- forms versions <id>
//   npm run operator -- forms upsert --def <form.json> [--pdf <template.pdf> | --blank] [--id <slug>] [--category <name>] [--reason <text>]
//   npm run operator -- forms copy <id> [--version <n>] [--draft-id <slug>] [--title <title>] [--reason <text>]
//   npm run operator -- forms publish <id> [--mode new|replace] [--target <targetId>] [--include-parent] [--reason <text>]
//   npm run operator -- forms unpublish <id> [--cascade]
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { sendAdminWelcomeEmail } from '../src/auth/welcome.js';
import { loadConfig } from '../src/config.js';
import {
  generateBlankTemplatePdf,
  getBuilderForm,
  importOperatorForm,
  inspectTemplatePdf,
  mirrorDirAndWrite,
  safeFormDir,
  safeTemplateFilename,
  validateAndPinCandidate,
  validateFormId,
} from '../src/forms/builder-service.js';
import { validateRegistryLinks } from '../src/forms/links.js';
import { loadRegistry, verifyTemplate } from '../src/forms/registry.js';
import {
  copyVaultFormToDraft,
  DEFAULT_FORM_CATEGORIES,
  listVaultCatalog,
  listVaultFormVersions,
  publishVaultForm,
  setVaultFormActive,
  syncBundledFormsToRepo,
} from '../src/forms/vault-service.js';
import { formatFormJson } from '../src/forms/xlsx-import.js';
import { createRepository } from '../src/storage/index.js';

const COMMANDS = ['reset-mfa', 'demote', 'promote', 'resend-welcome', 'import-form', 'forms'];
const REASON_MIN_LENGTH = 10;

function usage(msg) {
  if (msg) console.error(`error: ${msg}`);
  console.error(
    'usage:\n' +
      '  npm run operator -- reset-mfa      <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- demote         <email> <reason (>= 10 chars)> [--role pilot|mechanic|viewer]\n' +
      '  npm run operator -- promote        <email> <reason (>= 10 chars)>\n' +
      '  npm run operator -- resend-welcome [--email <email>] [--name <name>] [--reason <text>]\n' +
      '  npm run operator -- import-form --def <form.json> --pdf <template.pdf> [--id <slug>] [--category <name>] [--replace] [--activate] [--reason <text>]\n' +
      '  npm run operator -- forms <list|get|versions|upsert|copy|publish|unpublish> ...',
  );
  process.exit(2);
}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    reason: { type: 'string' },
    role: { type: 'string', default: 'pilot' },
    email: { type: 'string' },
    name: { type: 'string' },
    def: { type: 'string' },
    pdf: { type: 'string' },
    id: { type: 'string' },
    category: { type: 'string' },
    replace: { type: 'boolean', default: false },
    activate: { type: 'boolean', default: false },
    blank: { type: 'boolean', default: false },
    'page-size': { type: 'string', default: 'letter' },
    orientation: { type: 'string', default: 'portrait' },
    pages: { type: 'string', default: '1' },
    title: { type: 'string' },
    version: { type: 'string' },
    'draft-id': { type: 'string' },
    mode: { type: 'string', default: 'new' },
    target: { type: 'string' },
    'include-parent': { type: 'boolean', default: false },
    cascade: { type: 'boolean', default: false },
  },
});

const [command, ...restArgs] = positionals;
if (!command || !COMMANDS.includes(command)) usage(`command must be one of: ${COMMANDS.join(', ')}`);

if (command === 'resend-welcome') {
  const config = loadConfig();
  const recipientEmail = String(opts.email || restArgs[0] || config.auth.bootstrapAdmin.email || '').trim();
  if (!recipientEmail) usage('resend-welcome requires --email <email> or ADMIN_EMAIL');
  const recipientName = String(opts.name ?? config.auth.welcomeName ?? '').trim();
  const reason = String(opts.reason ?? 'operator_resend').trim() || 'operator_resend';

  const repo = await createRepository(config.db);
  try {
    await repo.migrate();
    const cliLogger = { log: (...a) => console.error(...a), warn: (...a) => console.error(...a), error: (...a) => console.error(...a) };
    const res = await sendAdminWelcomeEmail({
      repo,
      config,
      email: recipientEmail,
      displayName: recipientName,
      reason,
      isResend: true,
      logger: cliLogger,
    });
    console.log(JSON.stringify({ ok: true, command, recipient: res.recipient, expiresAt: res.expiresAt }, null, 2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

if (command === 'forms') {
  const [sub, argId] = restArgs;
  const SUBS = ['list', 'get', 'versions', 'upsert', 'copy', 'publish', 'unpublish'];
  if (!sub || !SUBS.includes(sub)) usage(`forms subcommand must be one of: ${SUBS.join(', ')}`);

  const config = loadConfig();
  const repo = await createRepository(config.db);
  const registry = loadRegistry(config.formsDir);
  try {
    await repo.migrate();
    await syncBundledFormsToRepo({ registry, repo, defaultActive: config.bundledFormsActive });

    if (sub === 'list') {
      const vault = await listVaultCatalog({ registry, repo, formsDir: config.formsDir });
      console.log(JSON.stringify({ ok: true, command: 'forms list', ...vault }, null, 2));
    } else if (sub === 'get') {
      const id = validateFormId(opts.id || argId || '');
      const [detail, verHist] = await Promise.all([
        getBuilderForm({ formsDir: config.formsDir, id, repo }),
        listVaultFormVersions({ registry, repo, formId: id }),
      ]);
      console.log(JSON.stringify({ ok: true, command: 'forms get', ...detail, versions: verHist.versions }, null, 2));
    } else if (sub === 'versions') {
      const id = validateFormId(opts.id || argId || '');
      const verHist = await listVaultFormVersions({ registry, repo, formId: id });
      console.log(JSON.stringify({ ok: true, command: 'forms versions', ...verHist }, null, 2));
    } else if (sub === 'upsert') {
      if (!opts.def) usage('forms upsert requires --def <form.json>');
      const rawDef = JSON.parse(await readFile(opts.def, 'utf8'));
      const cleanId = validateFormId(opts.id || argId || rawDef.id || '');
      const existing = await repo.getFormBundle(cleanId);
      const { dir } = safeFormDir(config.formsDir, cleanId);
      const templateName = safeTemplateFilename(rawDef.template || 'template.pdf');
      const diskTpl = path.join(dir, templateName);
      const hasDiskTpl = await stat(diskTpl).then((s) => s.isFile()).catch(() => false);

      let templateBytes;
      if (opts.pdf) {
        templateBytes = await readFile(opts.pdf);
      } else if (existing?.templatePdf) {
        templateBytes = existing.templatePdf;
      } else if (hasDiskTpl && !opts.blank) {
        templateBytes = await readFile(diskTpl);
      } else {
        templateBytes = await generateBlankTemplatePdf({
          pageSize: opts['page-size'],
          orientation: opts.orientation,
          pages: Number(opts.pages || 1),
          title: opts.title || rawDef.title || cleanId,
          includeHeader: true,
        });
      }

      const templateInfo = await inspectTemplatePdf(templateBytes);
      const candidateIn = structuredClone(rawDef);
      candidateIn.version = Number(rawDef.version || existing?.version || 1);
      if (opts.title) candidateIn.title = opts.title.trim();
      const cleanCategory =
        (opts.category && opts.category.trim().slice(0, 40)) ||
        candidateIn.category ||
        existing?.category ||
        DEFAULT_FORM_CATEGORIES[cleanId] ||
        'Custom';
      if (cleanCategory) candidateIn.category = cleanCategory;

      const candidate = validateAndPinCandidate({ id: cleanId, candidate: candidateIn, templateInfo });
      await verifyTemplate({ def: candidate, templateBytes });

      const candidateMap = new Map();
      for (const existingId of registry.ids()) {
        candidateMap.set(existingId, existingId === cleanId ? { def: candidate } : registry.get(existingId));
      }
      candidateMap.set(cleanId, { def: candidate });
      validateRegistryLinks(candidateMap);

      const isActive = existing ? Boolean(existing.active) : Boolean(registry.has(cleanId) && registry.isActive(cleanId));
      if (isActive) {
        throw Object.assign(
          new Error('Active forms are read-only. Use `forms copy` to create an inactive draft, edit, then `forms publish --mode replace`.'),
          { code: 'form_active_readonly' },
        );
      }

      const savedRow = await repo.saveVaultForm({
        id: cleanId,
        title: candidate.title,
        version: candidate.version || 1,
        templateSha256: candidate.templateSha256,
        origin: existing?.origin || (registry.isBundled(cleanId) ? 'bundled' : 'custom'),
        category: cleanCategory,
        status: 'configured',
        active: false,
        setActive: false,
        guestSigningEnabled: Boolean(candidate.guestSigning),
        definition: candidate,
        templatePdf: templateBytes,
      });

      await mirrorDirAndWrite(
        dir,
        [
          [candidate.template, templateBytes],
          ['form.json', formatFormJson(candidate)],
        ],
        { ignoreReadOnly: true },
      );
      await registry.reloadFromRepo(repo);

      await repo.appendAudit({
        actorUserId: null,
        action: 'form.agent_upserted',
        entityType: 'form',
        entityId: cleanId,
        details: {
          via: 'operator_cli',
          created: !existing,
          fieldCount: candidate.fields.length,
          templateSha256: candidate.templateSha256,
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });

      console.log(
        JSON.stringify(
          {
            ok: true,
            command: 'forms upsert',
            id: cleanId,
            created: !existing,
            active: Boolean(savedRow?.active),
            version: Number(savedRow?.version || candidate.version || 1),
            templateSha256: candidate.templateSha256,
          },
          null,
          2,
        ),
      );
    } else if (sub === 'copy') {
      const sourceFormId = validateFormId(opts.id || argId || '');
      const out = await copyVaultFormToDraft({
        formsDir: config.formsDir,
        registry,
        repo,
        sourceFormId,
        sourceVersion: opts.version ? Number(opts.version) : null,
        draftId: opts['draft-id'] || null,
        title: opts.title || null,
        actorUserId: null,
        auditDetails: {
          via: 'operator_cli',
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });
      console.log(JSON.stringify({ ok: true, command: 'forms copy', ...out }, null, 2));
    } else if (sub === 'publish') {
      const formId = validateFormId(opts.id || argId || '');
      const out = await publishVaultForm({
        formsDir: config.formsDir,
        registry,
        repo,
        formId,
        mode: opts.mode || 'new',
        replaceFormId: opts.target || null,
        includeParent: Boolean(opts['include-parent']),
        actorUserId: null,
        auditDetails: {
          via: 'operator_cli',
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });
      console.log(JSON.stringify({ ok: true, command: 'forms publish', ...out }, null, 2));
    } else if (sub === 'unpublish') {
      const formId = validateFormId(opts.id || argId || '');
      const out = await setVaultFormActive({
        registry,
        repo,
        formId,
        active: false,
        cascade: Boolean(opts.cascade),
        actorUserId: null,
      });
      console.log(JSON.stringify({ ok: true, command: 'forms unpublish', form: out.form, affectedForms: out.affectedForms }, null, 2));
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

if (command === 'import-form') {
  if (!opts.def) usage('import-form requires --def <form.json>');
  if (!opts.pdf) usage('import-form requires --pdf <template.pdf>');

  let def;
  try {
    def = JSON.parse(await readFile(opts.def, 'utf8'));
  } catch (err) {
    console.error(`error: failed to read/parse --def "${opts.def}": ${err.message}`);
    process.exit(1);
  }
  let templateBytes;
  try {
    templateBytes = await readFile(opts.pdf);
  } catch (err) {
    console.error(`error: failed to read --pdf "${opts.pdf}": ${err.message}`);
    process.exit(1);
  }

  const config = loadConfig();
  const repo = await createRepository(config.db);
  try {
    await repo.migrate();
    const form = await importOperatorForm({
      repo,
      formsDir: config.formsDir,
      def,
      templateBytes,
      id: opts.id || null,
      category: opts.category || null,
      replace: Boolean(opts.replace),
      activate: Boolean(opts.activate),
      reason: String(opts.reason ?? '').trim(),
    });
    console.log(JSON.stringify({ ok: true, command, form }, null, 2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

if (command === 'forms') {
  const [sub, argId] = restArgs;
  const SUBS = ['list', 'get', 'versions', 'upsert', 'copy', 'publish', 'unpublish'];
  if (!sub || !SUBS.includes(sub)) usage(`forms subcommand must be one of: ${SUBS.join(', ')}`);

  const config = loadConfig();
  const repo = await createRepository(config.db);
  const registry = loadRegistry(config.formsDir);
  try {
    await repo.migrate();
    await syncBundledFormsToRepo({ registry, repo, defaultActive: config.bundledFormsActive });

    if (sub === 'list') {
      const vault = await listVaultCatalog({ registry, repo, formsDir: config.formsDir });
      console.log(JSON.stringify({ ok: true, command: 'forms list', ...vault }, null, 2));
    } else if (sub === 'get') {
      const id = validateFormId(opts.id || argId || '');
      const [detail, verHist] = await Promise.all([
        getBuilderForm({ formsDir: config.formsDir, id, repo }),
        listVaultFormVersions({ registry, repo, formId: id }),
      ]);
      console.log(JSON.stringify({ ok: true, command: 'forms get', ...detail, versions: verHist.versions }, null, 2));
    } else if (sub === 'versions') {
      const id = validateFormId(opts.id || argId || '');
      const verHist = await listVaultFormVersions({ registry, repo, formId: id });
      console.log(JSON.stringify({ ok: true, command: 'forms versions', ...verHist }, null, 2));
    } else if (sub === 'upsert') {
      if (!opts.def) usage('forms upsert requires --def <form.json>');
      const rawDef = JSON.parse(await readFile(opts.def, 'utf8'));
      const cleanId = validateFormId(opts.id || argId || rawDef.id || '');
      const existing = await repo.getFormBundle(cleanId);
      const { dir } = safeFormDir(config.formsDir, cleanId);
      const templateName = safeTemplateFilename(rawDef.template || 'template.pdf');
      const diskTpl = path.join(dir, templateName);
      const hasDiskTpl = await stat(diskTpl).then((s) => s.isFile()).catch(() => false);

      let templateBytes;
      if (opts.pdf) {
        templateBytes = await readFile(opts.pdf);
      } else if (existing?.templatePdf) {
        templateBytes = existing.templatePdf;
      } else if (hasDiskTpl && !opts.blank) {
        templateBytes = await readFile(diskTpl);
      } else {
        templateBytes = await generateBlankTemplatePdf({
          pageSize: opts['page-size'],
          orientation: opts.orientation,
          pages: Number(opts.pages || 1),
          title: opts.title || rawDef.title || cleanId,
          includeHeader: true,
        });
      }

      const templateInfo = await inspectTemplatePdf(templateBytes);
      const candidateIn = structuredClone(rawDef);
      candidateIn.version = Number(rawDef.version || existing?.version || 1);
      if (opts.title) candidateIn.title = opts.title.trim();
      const cleanCategory =
        (opts.category && opts.category.trim().slice(0, 40)) ||
        candidateIn.category ||
        existing?.category ||
        DEFAULT_FORM_CATEGORIES[cleanId] ||
        'Custom';
      if (cleanCategory) candidateIn.category = cleanCategory;

      const candidate = validateAndPinCandidate({ id: cleanId, candidate: candidateIn, templateInfo });
      await verifyTemplate({ def: candidate, templateBytes });

      const candidateMap = new Map();
      for (const existingId of registry.ids()) {
        candidateMap.set(existingId, existingId === cleanId ? { def: candidate } : registry.get(existingId));
      }
      candidateMap.set(cleanId, { def: candidate });
      validateRegistryLinks(candidateMap);

      const isActive = existing ? Boolean(existing.active) : Boolean(registry.has(cleanId) && registry.isActive(cleanId));
      if (isActive) {
        throw Object.assign(
          new Error('Active forms are read-only. Use `forms copy` to create an inactive draft, edit, then `forms publish --mode replace`.'),
          { code: 'form_active_readonly' },
        );
      }

      const savedRow = await repo.saveVaultForm({
        id: cleanId,
        title: candidate.title,
        version: candidate.version || 1,
        templateSha256: candidate.templateSha256,
        origin: existing?.origin || (registry.isBundled(cleanId) ? 'bundled' : 'custom'),
        category: cleanCategory,
        status: 'configured',
        active: false,
        setActive: false,
        guestSigningEnabled: Boolean(candidate.guestSigning),
        definition: candidate,
        templatePdf: templateBytes,
      });

      await mirrorDirAndWrite(
        dir,
        [
          [candidate.template, templateBytes],
          ['form.json', formatFormJson(candidate)],
        ],
        { ignoreReadOnly: true },
      );
      await registry.reloadFromRepo(repo);

      await repo.appendAudit({
        actorUserId: null,
        action: 'form.agent_upserted',
        entityType: 'form',
        entityId: cleanId,
        details: {
          via: 'operator_cli',
          created: !existing,
          fieldCount: candidate.fields.length,
          templateSha256: candidate.templateSha256,
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });

      console.log(
        JSON.stringify(
          {
            ok: true,
            command: 'forms upsert',
            id: cleanId,
            created: !existing,
            active: Boolean(savedRow?.active),
            version: Number(savedRow?.version || candidate.version || 1),
            templateSha256: candidate.templateSha256,
          },
          null,
          2,
        ),
      );
    } else if (sub === 'copy') {
      const sourceFormId = validateFormId(opts.id || argId || '');
      const out = await copyVaultFormToDraft({
        formsDir: config.formsDir,
        registry,
        repo,
        sourceFormId,
        sourceVersion: opts.version ? Number(opts.version) : null,
        draftId: opts['draft-id'] || null,
        title: opts.title || null,
        actorUserId: null,
        auditDetails: {
          via: 'operator_cli',
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });
      console.log(JSON.stringify({ ok: true, command: 'forms copy', ...out }, null, 2));
    } else if (sub === 'publish') {
      const formId = validateFormId(opts.id || argId || '');
      const out = await publishVaultForm({
        formsDir: config.formsDir,
        registry,
        repo,
        formId,
        mode: opts.mode || 'new',
        replaceFormId: opts.target || null,
        includeParent: Boolean(opts['include-parent']),
        actorUserId: null,
        auditDetails: {
          via: 'operator_cli',
          ...(String(opts.reason || '').trim() ? { reason: String(opts.reason).trim() } : {}),
        },
      });
      console.log(JSON.stringify({ ok: true, command: 'forms publish', ...out }, null, 2));
    } else if (sub === 'unpublish') {
      const formId = validateFormId(opts.id || argId || '');
      const out = await setVaultFormActive({
        registry,
        repo,
        formId,
        active: false,
        cascade: Boolean(opts.cascade),
        actorUserId: null,
      });
      console.log(JSON.stringify({ ok: true, command: 'forms unpublish', form: out.form, affectedForms: out.affectedForms }, null, 2));
    }
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await repo.close();
  }
  process.exit(process.exitCode || 0);
}

const [email, ...rest] = restArgs;
if (!email) usage('missing <email>');

const reason = String(opts.reason ?? rest.join(' ')).trim();
if (reason.length < REASON_MIN_LENGTH) {
  usage(`documented reason must be at least ${REASON_MIN_LENGTH} characters`);
}

const config = loadConfig();
const repo = await createRepository(config.db);
try {
  await repo.migrate();
  const user = await repo.getUserByEmail(email);
  if (!user) {
    console.error(`User not found: ${email}`);
    process.exitCode = 1;
  } else {
    let updated;
    if (command === 'reset-mfa') {
      updated = await repo.operatorResetMfa({ userId: user.id, reason, demoteRole: opts.role });
    } else if (command === 'demote') {
      updated = await repo.operatorDemoteAdmin({ userId: user.id, reason, demoteRole: opts.role });
    } else {
      updated = await repo.operatorPromoteAdmin({ userId: user.id, reason });
    }
    console.log(
      JSON.stringify(
        {
          ok: true,
          command,
          user: {
            id: updated.id,
            email: updated.email,
            displayName: updated.displayName,
            role: updated.role,
            active: updated.active,
            mfaEnabled: updated.mfaEnabled,
          },
        },
        null,
        2,
      ),
    );
  }
} finally {
  await repo.close();
}
