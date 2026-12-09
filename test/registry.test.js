import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadRegistry, validateFormDefinition } from '../src/forms/registry.js';

const FORMS_DIR = new URL('../forms/', import.meta.url).pathname;

describe('form registry', () => {
  const registry = loadRegistry(FORMS_DIR);

  it('loads every form in forms/', () => {
    assert.deepEqual(registry.ids(), ['aircraft-release', 'cdc-attachment-a', 'mx-discrepancy-mel', 'tech-log-form1']);
  });

  it('lists summaries with template hashes', () => {
    const list = registry.list();
    for (const f of list) {
      assert.match(f.templateSha256, /^[0-9a-f]{64}$/);
      assert.ok(f.fieldCount > 0);
    }
    const cdc = list.find((f) => f.id === 'cdc-attachment-a');
    const form1 = list.find((f) => f.id === 'tech-log-form1');
    assert.equal(cdc.fieldCount, 11);
    assert.equal(cdc.ui, '/forms/cdc-attachment-a/');
    assert.equal(form1.fieldCount, 279);
    assert.equal(form1.ui, '/fill.html?form=tech-log-form1');
  });

  it('every template matches its pinned SHA-256 and AcroForm mapping', async () => {
    await registry.verifyTemplates();
    assert.equal(registry.get('cdc-attachment-a').def.handler, 'cdc-attachment-a');
    assert.equal(registry.get('tech-log-form1').def.handler, undefined);
  });

  it('refuses a template that does not match its pin', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-forms-'));
    try {
      mkdirSync(path.join(dir, 'demo'));
      writeFileSync(path.join(dir, 'demo', 'template.pdf'), '%PDF-not-the-pinned-one');
      writeFileSync(
        path.join(dir, 'demo', 'form.json'),
        JSON.stringify({ id: 'demo', title: 'Demo', template: 'template.pdf', templateSha256: '0'.repeat(64), fields: [] }),
      );
      assert.throws(() => loadRegistry(dir), /does not match pinned templateSha256/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown handlers', () => {
    assert.throws(
      () => validateFormDefinition({ id: 'x', title: 'X', template: 't.pdf', handler: 'nope', fields: [] }),
      /Unknown form handler "nope"/,
    );
  });

  it('throws a 404-style error for unknown forms', () => {
    assert.throws(() => registry.get('nope'), (err) => err.status === 404);
  });

  it('rejects broken definitions with every problem listed', () => {
    assert.throws(
      () =>
        validateFormDefinition(
          {
            id: 'Bad Id',
            template: 'x.pdf',
            fields: [
              { name: 'a', type: 'input', widget: 'text', source: 'overlay' },
              { name: 'a', type: 'nope', widget: 'text', source: 'acroform' },
              { name: 'c', type: 'input', widget: 'choice', source: 'acroform' },
            ],
          },
          { dirName: 'bad' },
        ),
      (err) => {
        assert.ok(err.errors.some((e) => e.includes('invalid id')));
        assert.ok(err.errors.some((e) => e.includes('title is required')));
        assert.ok(err.errors.some((e) => e.includes('need rect')));
        assert.ok(err.errors.some((e) => e.includes('duplicate name')));
        assert.ok(err.errors.some((e) => e.includes('type must be')));
        assert.ok(err.errors.some((e) => e.includes('choice fields need options')));
        return true;
      },
    );
  });

  it('fails to load when a template file is missing', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'r4f-forms-'));
    try {
      mkdirSync(path.join(dir, 'demo'));
      writeFileSync(
        path.join(dir, 'demo', 'form.json'),
        JSON.stringify({ id: 'demo', title: 'Demo', template: 'missing.pdf', fields: [] }),
      );
      assert.throws(() => loadRegistry(dir), /Template not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
