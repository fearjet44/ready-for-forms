// CLI helper to show or configure a serial scope / per-form serial line.
// Browser UI is available at /vault/form.html?form=<id> for MFA-verified administrators.
//   npm run serial-scope -- N123AB --form tech-log-form1            show a form's line (or its defaults)
//   npm run serial-scope -- DR-SMITH --form patient-consent --prefix "SM-" --padding 4 --start 100 --label "Dr. Smith"
//   npm run serial-scope -- N123AB --legacy --start 120              configure a legacy bare scope directly
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { expandPrefix, resolveFormSerialConfig } from '../src/forms/serial.js';
import { DEFAULT_FORM_CATEGORIES } from '../src/forms/vault-service.js';
import { DEFAULT_LINE_KEY, GLOBAL_SCOPE, normalizeLineKey, normalizeScope } from '../src/storage/serials.js';
import { createRepository } from '../src/storage/index.js';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    start: { type: 'string' },
    prefix: { type: 'string' },
    padding: { type: 'string' },
    label: { type: 'string' },
    form: { type: 'string', default: 'tech-log-form1' },
    legacy: { type: 'boolean', default: false },
  },
});
if (positionals.length !== 1) {
  console.error('usage: npm run serial-scope -- <LINE_KEY|default|global> [--form id] [--label text] [--start N] [--prefix P] [--padding N] [--legacy]');
  process.exit(2);
}

const config = loadConfig();
const registry = loadRegistry(config.formsDir);
const repo = await createRepository(config.db);
try {
  await repo.migrate();
  await registry.hydrateFromRepo(repo);
  const form = registry.get(opts.form);
  if (!form.def.serial) throw new Error(`${opts.form} has no serial block`);

  if (opts.legacy) {
    const scope = normalizeScope(positionals[0]);
    const cfg = resolveFormSerialConfig(form.def, await repo.getVaultForm(opts.form));
    const defaults = scope === GLOBAL_SCOPE
      ? { prefix: cfg.single?.prefix ?? '', padding: cfg.single?.padding ?? 5, startNumber: cfg.single?.startNumber ?? 1 }
      : { prefix: expandPrefix(cfg.lines?.prefixTemplate ?? '', scope), padding: cfg.lines?.padding ?? 5, startNumber: cfg.lines?.startNumber ?? 1 };
    const current = (await repo.getSerialScope(scope)) || defaults;
    const changing = ['start', 'prefix', 'padding'].some((k) => opts[k] !== undefined);
    if (!changing) {
      console.log(JSON.stringify({ scope, configured: 'nextNumber' in current, ...current }, null, 2));
    } else {
      const result = await repo.configureSerialScope({
        scope,
        prefix: opts.prefix ?? current.prefix,
        padding: opts.padding !== undefined ? Number(opts.padding) : current.padding,
        startNumber: opts.start !== undefined ? Number(opts.start) : current.startNumber,
      });
      console.log(JSON.stringify(result, null, 2));
    }
  } else {
    const lineKey = normalizeLineKey(positionals[0]);
    const formRecord = await repo.getVaultForm(opts.form);
    const cfg = resolveFormSerialConfig(form.def, formRecord);
    let current = await repo.getFormSerialScope(opts.form, lineKey);
    if (!current && opts.form === 'tech-log-form1') {
      const bare = lineKey === DEFAULT_LINE_KEY ? GLOBAL_SCOPE : lineKey;
      current = (await repo.listSerialScopes()).find((s) => !s.formId && !s.isDocumentScope && s.scope === bare) || null;
    }
    const defaults = lineKey === DEFAULT_LINE_KEY
      ? { prefix: cfg.single?.prefix ?? '', padding: cfg.single?.padding ?? 5, startNumber: cfg.single?.startNumber ?? 1, label: 'Default' }
      : { prefix: expandPrefix(cfg.lines?.prefixTemplate ?? '', lineKey), padding: cfg.lines?.padding ?? 5, startNumber: cfg.lines?.startNumber ?? 1, label: lineKey };
    const base = current || defaults;
    const changing = ['start', 'prefix', 'padding', 'label'].some((k) => opts[k] !== undefined);
    if (!changing) {
      console.log(JSON.stringify({ formId: opts.form, lineKey, configured: Boolean(current), ...base }, null, 2));
    } else {
      await repo.upsertForm({
        id: form.def.id,
        title: form.def.title,
        version: form.def.version || 1,
        templateSha256: form.templateSha256,
        origin: registry.isBundled(form.def.id) ? 'bundled' : 'custom',
        category: form.def.category || DEFAULT_FORM_CATEGORIES[form.def.id] || '',
        active: registry.isActive(form.def.id),
        status: 'configured',
      });
      const result = await repo.configureFormSerialScope({
        formId: opts.form,
        lineKey,
        label: opts.label ?? base.label ?? lineKey,
        prefix: opts.prefix ?? base.prefix,
        padding: opts.padding !== undefined ? Number(opts.padding) : base.padding,
        startNumber: opts.start !== undefined ? Number(opts.start) : base.startNumber,
        adoptLegacyScope: opts.form === 'tech-log-form1' ? (lineKey === DEFAULT_LINE_KEY ? GLOBAL_SCOPE : lineKey) : null,
      });
      console.log(JSON.stringify(result, null, 2));
    }
  }
} finally {
  await repo.close();
}
