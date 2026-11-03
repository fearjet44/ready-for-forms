import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseBool } from '../src/config.js';

describe('config', () => {
  it('defaults to DRY_RUN when no Postmark token is set', () => {
    assert.equal(loadConfig({}).dryRun, true);
    assert.equal(loadConfig({ POSTMARK_SERVER_TOKEN: 't' }).dryRun, false);
  });

  it('honours explicit DRY_RUN either way', () => {
    assert.equal(loadConfig({ POSTMARK_SERVER_TOKEN: 't', DRY_RUN: 'true' }).dryRun, true);
    assert.equal(loadConfig({ DRY_RUN: 'false' }).dryRun, false);
  });

  it('treats the default recipient as optional', () => {
    assert.equal(loadConfig({}).mail.defaultRecipient, '');
    assert.equal(loadConfig({ DEFAULT_RECIPIENT: ' fltdocs@example.com ' }).mail.defaultRecipient, 'fltdocs@example.com');
  });

  it('reads PORT, DATABASE_URL and DB_PATH', () => {
    const c = loadConfig({ PORT: '10000', DATABASE_URL: 'postgres://u:p@h/db', DB_PATH: '/tmp/x.sqlite' });
    assert.equal(c.port, 10000);
    assert.equal(c.host, '0.0.0.0');
    assert.equal(c.db.databaseUrl, 'postgres://u:p@h/db');
    assert.equal(c.db.dbPath, '/tmp/x.sqlite');
  });

  it('parseBool handles common spellings', () => {
    assert.equal(parseBool('YES', false), true);
    assert.equal(parseBool('off', true), false);
    assert.equal(parseBool('maybe', true), true);
    assert.equal(parseBool(undefined, false), false);
  });
});
