export const DEFAULT_SIGNING_INTENT =
  'I intend to execute this electronic signature and confirm the entered information is accurate.';

/**
 * Resolve the effective single-stage signing config for a form definition.
 *
 * - Multi-stage forms (`stages`) manage signing per stage -> returns `null`.
 * - Explicit `def.signing === null` or `def.signing === false` opts out -> returns `null`.
 * - Explicit `def.signing` object -> returned as-is.
 * - Generic / custom single-stage form with at least one input signature field and omitted
 *   `def.signing` -> defaults to signed (PIN + intent) on the first signature field so
 *   custom forms never silently skip PIN verification or drop signer/signature-hash evidence.
 *   Non-generic bundled handlers (e.g. `cdc-attachment-a`) are excluded unless configured.
 */
export function resolveEffectiveSigning(def) {
  if (!def || typeof def !== 'object') return null;
  if (Array.isArray(def.stages) && def.stages.length > 0) return null;
  if (def.signing === null || def.signing === false) return null;
  if (def.signing && typeof def.signing === 'object') return def.signing;
  if (def.handler && def.handler !== 'generic') return null;
  const sigField = (def.fields || []).find((f) => f && f.widget === 'signature' && f.type !== 'calculated');
  if (!sigField) return null;
  return {
    field: sigField.name,
    requirePin: true,
    intent: DEFAULT_SIGNING_INTENT,
  };
}
