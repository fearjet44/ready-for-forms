// Ported from AB-Jets/cdc-attestation test/dryrun-label.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDryRun, loadConfig } from '../../src/config.js';
import { createServer } from '../../src/app.js';
import { submitLabel, SUBMIT_LABEL_LIVE, SUBMIT_LABEL_DRY } from '../../public/logic.js';
import { silentLogger } from '../helpers.js';

test('parseDryRun: default on; only explicit off values turn it off', () => {
  for (const v of [undefined, null, '', ' ', '1', 'true', 'yes', 'on', 'garbage']) assert.equal(parseDryRun(v), true, String(v));
  for (const v of ['0', 'false', 'FALSE', 'False', 'no', 'off', ' 0 ', '0\n']) assert.equal(parseDryRun(v), false, JSON.stringify(v));
});
test('submitLabel follows runtime config; unknown config fails safe to dry run', () => {
  assert.equal(submitLabel({ dryRun: false }), SUBMIT_LABEL_LIVE);
  assert.equal(submitLabel({ dryRun: true }), SUBMIT_LABEL_DRY);
  assert.equal(submitLabel(undefined), SUBMIT_LABEL_DRY);
  assert.equal(submitLabel({}), SUBMIT_LABEL_DRY);
});
test('label and send logic share one DRY_RUN value at runtime (/api/config)', async () => {
  for (const [v, dry] of [[undefined, true], ['1', true], ['0', false], [' false ', false]]) {
    const env = v === undefined ? {} : { DRY_RUN: v };
    const cfg = loadConfig(env);
    const s = createServer({ config: cfg, logger: silentLogger }).listen(0);
    await new Promise((r) => s.once('listening', r));
    try {
      const u = `http://127.0.0.1:${s.address().port}`;
      const r = await fetch(u + '/api/config'); const j = await r.json();
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(j.dryRun, dry); assert.equal(cfg.dryRun, dry);
      assert.equal(submitLabel(j), dry ? SUBMIT_LABEL_DRY : SUBMIT_LABEL_LIVE);
      // Scripts that read the label must never be served from cache (iPad Safari keeps old tabs alive).
      for (const p of ['/forms/cdc-attachment-a/app.js', '/logic.js', '/fill.js']) {
        const a = await fetch(u + p); assert.equal(a.status, 200, p); assert.equal(a.headers.get('cache-control'), 'no-store', p); await a.text();
      }
    } finally { s.close(); }
  }
});
test('both form pages refetch /api/config on pageshow (bfcache) and visibilitychange', async () => {
  const { readFile } = await import('node:fs/promises');
  for (const p of ['../../public/forms/cdc-attachment-a/app.js', '../../public/fill.js']) {
    const src = await readFile(new URL(p, import.meta.url), 'utf8');
    assert.match(src, /addEventListener\('pageshow', \(e\) => \{ if \(e\.persisted\)/, p);
    assert.match(src, /addEventListener\('visibilitychange'/, p);
    assert.match(src, /fetch\('\/api\/config', \{ cache: 'no-store' \}\)/, p);
    assert.match(src, /submitLabel\(/, p);
  }
});
