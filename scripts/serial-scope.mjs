// CLI helper to show or configure a serial scope (a tail, or 'global').
// Browser UI is available at /configure/ for MFA-verified administrators.
//   npm run serial-scope -- N123AB                      show the scope (or the defaults it would get)
//   npm run serial-scope -- N123AB --start 120          set START (never moves the counter backwards)
//   npm run serial-scope -- N123AB --prefix "3AB " --padding 6
// Unspecified settings keep the scope's current values, or the form's defaults for a new scope.
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config.js';
import { loadRegistry } from '../src/forms/registry.js';
import { scopeDefaults } from '../src/forms/serial.js';
import { normalizeScope } from '../src/storage/serials.js';
import { createRepository } from '../src/storage/index.js';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    start: { type: 'string' },
    prefix: { type: 'string' },
    padding: { type: 'string' },
    form: { type: 'string', default: 'tech-log-form1' },
  },
});
if (positionals.length !== 1) {
  console.error('usage: npm run serial-scope -- <TAIL|global> [--start N] [--prefix P] [--padding N] [--form id]');
  process.exit(2);
}

const config = loadConfig();
const form = loadRegistry(config.formsDir).get(opts.form);
if (!form.def.serial) throw new Error(`${opts.form} has no serial block`);
const scope = normalizeScope(positionals[0]);
const repo = await createRepository(config.db);
try {
  await repo.migrate();
  const current = (await repo.getSerialScope(scope)) || scopeDefaults(form.def, scope);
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
} finally {
  await repo.close();
}
