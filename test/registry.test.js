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
    assert.deepEqual(registry.ids(), ['cdc-attachment-a', 'tech-log-form1']);
  });

  it('lists summaries with template hashes', () => {
    const list = registry.list();
    for (const f of list) {
      assert.match(f.templateSha256, /^[0-9a-f]{64}$/);
      assert.ok(f.fieldCount > 0);
    }
    assert.equal(list.find((f) => f.id === 'cdc-attachment-a').fieldCount, 12);
    assert.equal(list.find((f) => f.id === 'tech-log-form1').fieldCount, 281);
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
