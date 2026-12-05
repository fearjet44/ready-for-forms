// Ported from AB-Jets/cdc-attestation test/ui.test.js, updated for unified crew sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { safeNextUrl, needsNextConfirm, flightHasContent, FLIGHT_FIELDS, PERSON_TEXT_FIELDS } from '../../public/logic.js';
import { loadConfig } from '../../src/config.js';
import { createServer } from '../../src/app.js';
import { createRepository } from '../../src/storage/index.js';
import { sample, registry, toBody } from './fixtures.js';
import { createAuthClient, seedUser, silentLogger } from '../helpers.js';

test('safeNextUrl allows only relative in-app paths', () => {
  assert.equal(safeNextUrl('/batch/#/b/1'), '/batch/#/b/1');
  assert.equal(safeNextUrl('/fill.html?form=tech-log-form1'), '/fill.html?form=tech-log-form1');
  assert.equal(safeNextUrl('https://evil.com'), '/');
  assert.equal(safeNextUrl('//evil.com'), '/');
  assert.equal(safeNextUrl('/\\evil.com'), '/');
  assert.equal(safeNextUrl(''), '/');
});

test('next person confirm only for unsent ink; flight vs person field sets are disjoint', () => {
  assert.equal(needsNextConfirm({ inked: true, submitted: false }), true);
  assert.equal(needsNextConfirm({ inked: true, submitted: true }), false);
  assert.equal(needsNextConfirm({ inked: false, submitted: false }), false);
  assert.deepEqual(FLIGHT_FIELDS, ['tail', 'date', 'depAirport', 'arrAirport']);
  assert.ok(!PERSON_TEXT_FIELDS.some((k) => FLIGHT_FIELDS.includes(k)));
  for (const k of ['printedName', 'behalfOf', 'role']) assert.ok(PERSON_TEXT_FIELDS.includes(k));
  assert.equal(flightHasContent({ tail: '', date: '' }), false); assert.equal(flightHasContent({ depAirport: 'KMSP' }), true);
});

test('role is per person: shown with flight details but cleared by Next person, never by flight Clear', async () => {
  assert.ok(PERSON_TEXT_FIELDS.includes('role'));
  assert.ok(!FLIGHT_FIELDS.includes('role'));
  const { readFile } = await import('node:fs/promises');
  const app = await readFile(new URL('../../public/forms/cdc-attachment-a/app.js', import.meta.url), 'utf8');
  assert.match(app, /for \(const k of PERSON_TEXT_FIELDS\) \$\(k\)\.value = ''/);
  assert.match(app, /for \(const k of FLIGHT_FIELDS\) \$\(k\)\.value = ''/);
});

async function withServer(config, fn) {
  const repo = await createRepository({ dbPath: ':memory:' });
  await repo.migrate();
  for (const f of registry.list()) await repo.upsertForm(f);
  await seedUser(repo, { email: 'crew@example.com', displayName: 'Crew', role: 'pilot' });
  const s = createServer({ config, registry, repo, logger: silentLogger }).listen(0);
  await new Promise((r) => s.once('listening', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`); } finally { await new Promise((r) => s.close(r)); await repo.close(); }
}

const SUBMIT = '/api/forms/cdc-attachment-a/submit';

test('/api/auth/login: valid login issues HttpOnly session cookie for submit, bad logins 401 then 429', async () => {
  await withServer({ ...loadConfig({}), outDir: '/tmp/cdc-ui' }, async (u) => {
    const client = createAuthClient(u);
    assert.equal((await client.login('crew@example.com', 'long-test-passphrase')).status, 200);
    assert.equal((await client.post(SUBMIT, toBody(sample()))).status, 200);

    const bad = createAuthClient(u);
    for (let i = 0; i < 4; i++) assert.equal((await bad.login('crew@example.com', 'wrong')).status, 401);
    const fifth = await bad.login('crew@example.com', 'wrong');
    assert.equal(fifth.status, 429);
    assert.ok((await fifth.json()).throttled);
    assert.equal((await bad.login('crew@example.com', 'long-test-passphrase')).status, 429);
  });
});
