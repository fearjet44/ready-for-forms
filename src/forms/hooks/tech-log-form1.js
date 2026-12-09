import { validateTechLogForm1Errors } from '../../../public/tech-log-validation.js';

/**
 * Pure hooks for Tech Log Form 1 (Challenger).
 * Enforces cross-field aviation consistency rules on sign/submit.
 */
export function validateStage({ values = {}, locked = {} } = {}) {
  return validateTechLogForm1Errors({ ...locked, ...values });
}

export default { validateStage };
