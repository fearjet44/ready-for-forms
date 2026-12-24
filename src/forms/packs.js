import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Declarative starter-form packs (Issue #84 Phase 1A). Packs live in `forms/packs.json`
 * and map a pack id to the bundled form ids it selects. The STARTER_PACK env var picks
 * which pack(s) a workspace seeds and loads from disk; forms already persisted in the
 * database are always preserved regardless of pack selection (see registry.js).
 */

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
export const DEFAULT_STARTER_PACK = 'aviation';

/**
 * Read and validate `<formsDir>/packs.json`. Returns the parsed manifest
 * (`{ version, packs }`) or `null` when the file does not exist (e.g. a custom or
 * temp forms directory without a manifest). Throws with a clear message when the
 * manifest exists but is malformed.
 */
export function loadPacksManifest(formsDir) {
  const manifestPath = path.join(formsDir, 'packs.json');
  if (!existsSync(manifestPath)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`packs.json is not valid JSON: ${err.message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('packs.json must be a JSON object with a "packs" array');
  }
  if (raw.version !== 1) {
    throw new Error(`Unsupported packs.json version "${raw.version}" (expected 1)`);
  }
  if (!Array.isArray(raw.packs)) {
    throw new Error('packs.json must have a "packs" array');
  }
  const seen = new Set();
  for (const pack of raw.packs) {
    const id = pack && typeof pack === 'object' ? pack.id : undefined;
    if (typeof id !== 'string' || !id || !SLUG_RE.test(id)) {
      throw new Error(`packs.json: pack id ${JSON.stringify(id)} must be a non-empty lowercase slug`);
    }
    if (seen.has(id)) {
      throw new Error(`packs.json: duplicate pack id "${id}"`);
    }
    seen.add(id);
    if (!Array.isArray(pack.forms) || pack.forms.some((f) => typeof f !== 'string' || !f)) {
      throw new Error(`packs.json: pack "${id}" forms must be an array of non-empty strings`);
    }
  }
  return raw;
}

/**
 * Parse the STARTER_PACK env string. Unset/empty defaults to `['aviation']` for
 * backward compatibility with existing installs. Splits on commas, trims,
 * lowercases, and deduplicates. `'none'` alone yields `['none']`; when combined
 * with real pack ids, `'none'` is dropped.
 */
export function parseStarterPacks(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return [DEFAULT_STARTER_PACK];
  const ids = [];
  for (const piece of s.split(',')) {
    const id = piece.trim().toLowerCase();
    if (id && !ids.includes(id)) ids.push(id);
  }
  if (!ids.length) return [DEFAULT_STARTER_PACK];
  if (ids.length === 1 && ids[0] === 'none') return ['none'];
  return ids.filter((id) => id !== 'none');
}

/**
 * Resolve the set of bundled form ids selected by `packIds`.
 * - `['none']` (or an empty list) → an empty Set, even without a packs.json.
 * - No `packs.json` on disk → `null` (no disk filter: load every valid form dir).
 * - Otherwise → a Set with the union of every requested pack's `forms`.
 * Throws when a requested pack id is not in the manifest.
 */
export function resolveStarterPackFormIds(formsDir, packIds) {
  const ids = Array.isArray(packIds) ? packIds : [];
  if (!ids.length || (ids.length === 1 && ids[0] === 'none')) return new Set();
  const manifest = loadPacksManifest(formsDir);
  if (!manifest) return null;
  const byId = new Map(manifest.packs.map((p) => [p.id, p]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) {
    const valid = [...byId.keys()].join(', ');
    throw new Error(`Unknown STARTER_PACK id(s): ${unknown.map((u) => `"${u}"`).join(', ')}. Valid pack ids: ${valid}`);
  }
  const union = new Set();
  for (const id of ids) {
    for (const formId of byId.get(id).forms) union.add(formId);
  }
  return union;
}