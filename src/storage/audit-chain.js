import { createHash } from 'node:crypto';

/**
 * Deterministic compact JSON encoding with sorted object keys so Postgres JSONB
 * and SQLite JSON text always hash identically.
 */
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  const normalized = JSON.parse(JSON.stringify(value));
  return serializeCanonical(normalized);
}

function serializeCanonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serializeCanonical).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${serializeCanonical(value[k])}`).join(',')}}`;
}

/**
 * Compute the SHA-256 hex digest for an audit_log row.
 * Excludes `id` so the hash can be written in a single append-only INSERT.
 */
export function computeAuditEntryHash({
  prevHash = null,
  occurredAt,
  actorUserId = null,
  action,
  entityType,
  entityId = null,
  details = {},
}) {
  const payload = canonicalJson({
    v: 1,
    prevHash: prevHash ?? null,
    occurredAt: String(occurredAt),
    actorUserId: actorUserId == null ? null : Number(actorUserId),
    action: String(action),
    entityType: String(entityType),
    entityId: entityId == null ? null : String(entityId),
    details: details == null ? {} : details,
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Normalize audit fields, generate a UTC ISO-8601 timestamp, and compute the
 * chained SHA-256 entryHash ready for a single INSERT into audit_log.
 */
export function prepareAuditRecord({ prevHash = null, actorUserId = null, action, entityType, entityId = null, details = {} }) {
  const occurredAt = new Date().toISOString();
  const actorId = actorUserId == null ? null : Number(actorUserId);
  const entityIdStr = entityId == null ? null : String(entityId);
  const normalizedDetails = details == null ? {} : details;
  const detailsJson = canonicalJson(normalizedDetails);
  const entryHash = computeAuditEntryHash({
    prevHash,
    occurredAt,
    actorUserId: actorId,
    action,
    entityType,
    entityId: entityIdStr,
    details: normalizedDetails,
  });
  return { occurredAt, actorId, action, entityType, entityIdStr, detailsJson, prevHash, entryHash };
}

/**
 * Create a stateful verifier for audit_log entries fed in ascending `id` order.
 * Supports an unchained legacy prefix (both prevHash and entryHash NULL) prior
 * to the first chained row, and fails on any mid-chain NULL, link mismatch, or
 * hash mismatch.
 */
export function createAuditChainVerifier() {
  let total = 0;
  let checked = 0;
  let chained = 0;
  let legacy = 0;
  let expectedPrevHash = null;
  let headId = null;
  let headHash = null;
  let brokenAt = null;

  return {
    push(entry) {
      total += 1;
      if (brokenAt !== null) return false;
      checked += 1;

      const prevHash = entry.prevHash ?? null;
      const entryHash = entry.entryHash ?? null;

      if (entryHash == null) {
        if (chained > 0 || prevHash != null) {
          brokenAt = {
            id: entry.id,
            reason: 'missing_entry_hash',
            expectedPrevHash,
            actualPrevHash: prevHash,
          };
          return false;
        }
        legacy += 1;
        return true;
      }

      if (prevHash !== expectedPrevHash) {
        brokenAt = {
          id: entry.id,
          reason: 'prev_hash_mismatch',
          expectedPrevHash,
          actualPrevHash: prevHash,
        };
        return false;
      }

      const expectedEntryHash = computeAuditEntryHash(entry);
      if (entryHash !== expectedEntryHash) {
        brokenAt = {
          id: entry.id,
          reason: 'entry_hash_mismatch',
          expectedEntryHash,
          actualEntryHash: entryHash,
        };
        return false;
      }

      chained += 1;
      expectedPrevHash = entryHash;
      headId = entry.id;
      headHash = entryHash;
      return true;
    },

    result(totalOverride = total) {
      return {
        ok: brokenAt === null,
        total: totalOverride,
        checked,
        chained,
        legacy,
        headId,
        headHash,
        brokenAt,
      };
    },
  };
}

/** Verify an ordered array/iterable of audit entries. */
export function verifyAuditEntries(entries) {
  const verifier = createAuditChainVerifier();
  for (const entry of entries) verifier.push(entry);
  return verifier.result();
}
