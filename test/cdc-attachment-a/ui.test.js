// Ported from AB-Jets/cdc-attestation test/ui.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateDecision, unlockOutcome, needsNextConfirm, flightHasContent, FLIGHT_FIELDS, PERSON_TEXT_FIELDS, UNLOCK_KEY } from '../../public/logic.js';
import { loadConfig } from '../../src/config.js';
import { createServer, unlockToken } from '../../src/app.js';
import { sample, toBody } from './fixtures.js';
import { silentLogger } from '../helpers.js';

test('gate: open when no code, overlay when required & not unlocked, open when unlocked, fail closed on error', () => {
  assert.equal(gateDecision({ config: { accessCodeRequired: false } }), 'open');
  assert.equal(gateDecision({ config: { accessCodeRequired: true }, stored: null }), 'overlay');
  assert.equal(gateDecision({ config: { accessCodeRequired: true }, stored: 'tok' }), 'open');
  assert.equal(gateDecision({ error: true, stored: 'tok' }), 'overlay');
  assert.equal(gateDecision({ config: {} }), 'overlay');
  assert.equal(UNLOCK_KEY, 'cdc-att-unlocked');
});
test('unlock outcomes map to UI messages', () => {
  assert.deepEqual(unlockOutcome(200, { ok: true, unlockToken: 't' }), { ok: true, token: 't' });
  assert.equal(unlockOutcome(401).msg, 'Incorrect access code');
  assert.match(unlockOutcome(429).msg, /Too many attempts/);
  assert.equal(unlockOutcome(0).ok, false);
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
  const s = createServer({ config, logger: silentLogger }).listen(0);
  await new Promise((r) => s.once('listening', r));
  try { await fn(`http://127.0.0.1:${s.address().port}`); } finally { s.close(); }
}
const post = (u, p, b) => fetch(u + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
const SUBMIT = '/api/forms/cdc-attachment-a/submit';

test('/api/unlock: correct code returns token (not the code), token works for submit, wrong code 401, throttled 429', async () => {
  await withServer({ ...loadConfig({ ACCESS_CODE: 's3cret' }), outDir: '/tmp/cdc-ui' }, async (u) => {
    const cfgBody = await (await fetch(u + '/api/config')).text(); assert.doesNotMatch(cfgBody, /s3cret/);
    const r = await post(u, '/api/unlock', { accessCode: 's3cret' }); const j = await r.json();
    assert.equal(r.status, 200); assert.equal(j.unlockToken, unlockToken('s3cret')); assert.notEqual(j.unlockToken, 's3cret');
    assert.equal((await post(u, SUBMIT, toBody({ ...sample(), accessCode: undefined, unlockToken: j.unlockToken }))).status, 200);
    const bad = await post(u, '/api/unlock', { accessCode: 'nope' }); assert.equal(bad.status, 401); assert.equal((await bad.json()).error, 'Incorrect access code');
    for (let i = 0; i < 3; i++) await post(u, '/api/unlock', { accessCode: 'nope' });
    const fifth = await post(u, '/api/unlock', { accessCode: 'nope' }); assert.equal(fifth.status, 429); assert.ok((await fifth.json()).throttled);
    assert.equal((await post(u, '/api/unlock', { accessCode: 's3cret' })).status, 429);
  });
});
test('/api/unlock when no ACCESS_CODE: open', async () => {
  await withServer(loadConfig({}), async (u) => assert.equal((await post(u, '/api/unlock', {})).status, 200));
});
