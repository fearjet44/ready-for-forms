import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (relPath) => readFileSync(join(rootDir, relPath), 'utf8');

describe('release manifests', () => {
  it('keeps package-lock.json and MODC manifests aligned with package.json version', () => {
    const pkg = JSON.parse(readText('package.json'));
    const lock = JSON.parse(readText('package-lock.json'));
    const omarchyManifest = readText('ready-for-forms/omarchy-app.yml');
    const compose = readText('ready-for-forms/docker-compose.yml');

    assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.equal(lock.version, pkg.version, 'package-lock.json top-level version mismatch');
    assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json root package version mismatch');

    const omarchyVersion = omarchyManifest.match(/^version:\s*["']?([^"'\s#]+)["']?\s*$/m)?.[1];
    assert.equal(omarchyVersion, pkg.version, 'ready-for-forms/omarchy-app.yml version mismatch');

    const composeTag = compose.match(/^\s*image:\s*ghcr\.io\/fearjet44\/ready-for-forms:([^\s#]+)\s*$/m)?.[1];
    assert.equal(composeTag, pkg.version, 'ready-for-forms/docker-compose.yml image tag mismatch');
  });

  it('passes through key optional env vars in ready-for-forms/docker-compose.yml', () => {
    const compose = readText('ready-for-forms/docker-compose.yml');
    for (const key of [
      'DEFAULT_TIMEZONE',
      'R4F_PLAN',
      'BUNDLED_FORMS_ACTIVE',
      'STARTER_PACK',
      'FORMS_AGENT_TOKEN_SHA256',
      'PDF_SIGNING_CERT_PEM',
      'PDF_SIGNING_KEY_PEM',
    ]) {
      assert.match(compose, new RegExp(`^\\s*${key}:\\s*["']?\\$\\{${key}:-`, 'm'), `missing ${key} pass-through`);
    }
  });
});
