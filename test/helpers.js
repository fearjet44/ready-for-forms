import assert from 'node:assert/strict';
import { once } from 'node:events';
import net from 'node:net';
import { inflateSync } from 'node:zlib';
import { PDFDocument, PDFName, PDFRawStream, PDFArray, PDFDict } from 'pdf-lib';
import { encryptMfaSecret, generateTotpSecret, totpAt } from '../src/auth/mfa.js';
import { createAuthService } from '../src/auth/service.js';
import { loadConfig } from '../src/config.js';

export const TEST_MFA_KEY = Buffer.alloc(32, 0x42).toString('base64');

/** Decoded content-stream text of page `index` (all streams concatenated). */
export async function pageContent(bytes, index = 0) {
  const doc = await PDFDocument.load(bytes);
  const page = doc.getPage(index);
  const contents = page.node.Contents();
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
  return streams
    .map((s) => {
      if (!(s instanceof PDFRawStream)) return Buffer.from(s.getContents()).toString('latin1');
      const filter = s.dict.get(PDFName.of('Filter'));
      const raw = Buffer.from(s.contents);
      return (filter && filter.toString() === '/FlateDecode' ? inflateSync(raw) : raw).toString('latin1');
    })
    .join('\n');
}

/** pdf-lib writes standard-font text as hex WinAnsi strings, e.g. <4B544542> for KTEB. */
export const hexText = (s) => `<${Buffer.from(s, 'latin1').toString('hex').toUpperCase()}>`;

export async function imageCount(bytes, index = 0) {
  const doc = await PDFDocument.load(bytes);
  const resources = doc.getPage(index).node.Resources();
  const xobjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  if (!xobjects) return 0;
  return xobjects.keys().filter((k) => {
    const obj = doc.context.lookup(xobjects.get(k));
    return obj?.dict?.get(PDFName.of('Subtype'))?.toString() === '/Image';
  }).length;
}

/**
 * Centres of ellipses drawn by pdf-lib's drawEllipse: the path starts at (cx - rx, cy) and the
 * first Bezier segment ends at (cx, cy - ry).
 */
export function ellipseCenters(content) {
  const re = /(-?[\d.]+) (-?[\d.]+) m\n(?:-?[\d.]+ ){4}(-?[\d.]+) -?[\d.]+ c\n/g;
  const r = (n) => Math.round(Number(n) * 10) / 10;
  return [...content.matchAll(re)].map((m) => ({ cx: r(m[3]), cy: r(m[2]) }));
}

export const silentLogger = { info() {}, warn() {}, error() {}, log() {} };

/**
 * Allocate `count` distinct ephemeral localhost ports by holding all listeners open
 * simultaneously before closing them, preventing consecutive freePort() calls from
 * receiving the same port number.
 */
export async function freePorts(count = 2) {
  const servers = [];
  try {
    for (let i = 0; i < count; i++) {
      const s = net.createServer();
      s.listen(0, '127.0.0.1');
      await once(s, 'listening');
      servers.push(s);
    }
    return servers.map((s) => s.address().port);
  } finally {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
  }
}

export async function seedUser(repo, { email = 'pilot@example.com', displayName = 'Test Pilot', role = 'pilot', password = 'long-test-passphrase', pin } = {}) {
  const authService = createAuthService({ repo, config: loadConfig({}) });
  return authService.createUser({ email, displayName, role, password, pin });
}

export async function seedMfaAdmin(
  repo,
  { email = 'admin@example.com', displayName = 'Chief Pilot', password = 'admin-long-passphrase', pin, mfaKey = TEST_MFA_KEY } = {},
) {
  const user = await seedUser(repo, { email, displayName, role: 'admin', password, pin });
  const mfaSecret = generateTotpSecret();
  const encrypted = encryptMfaSecret(mfaSecret, user.id, mfaKey);
  const updated = await repo.updateUser(user.id, { mfaSecret: encrypted });
  return { ...updated, mfaSecret };
}

export async function loginAdminWithMfa(client, email, password, mfaSecret, nowMs = Date.now()) {
  const loginRes = await client.login(email, password);
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.mfaRequired, true);
  const step = Math.floor(nowMs / 1000 / 30);
  const code = totpAt(mfaSecret, step);
  const verifyRes = await client.post('/api/auth/mfa/verify', { code });
  assert.equal(verifyRes.status, 200);
  return { res: verifyRes, body: await verifyRes.json() };
}

export function createAuthClient(base) {
  let cookie = '';
  const req = async (method, p, { json, body, headers = {}, csrf = true, bearer = null } = {}) => {
    const h = { ...headers };
    if (method !== 'GET' && method !== 'HEAD' && csrf && !bearer) h['X-R4F-CSRF'] = '1';
    if (bearer) h.Authorization = `Bearer ${bearer}`;
    else if (cookie) h.Cookie = cookie;
    if (json !== undefined) {
      h['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    }
    const res = await fetch(base + p, { method, headers: h, body });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
  return {
    req,
    get: (p, opts) => req('GET', p, opts),
    post: (p, json, opts) => req('POST', p, { json, ...opts }),
    put: (p, json, opts) => req('PUT', p, { json, ...opts }),
    patch: (p, json, opts) => req('PATCH', p, { json, ...opts }),
    login: (email = 'pilot@example.com', password = 'long-test-passphrase', opts = {}) =>
      req('POST', '/api/auth/login', { json: { email, password }, ...opts }),
    logout: () => req('POST', '/api/auth/logout'),
    clearCookie: () => { cookie = ''; },
    getCookie: () => cookie,
  };
}
