/**
 * Error raised by delivery adapters when delivering a job fails.
 * `retryable: true` triggers exponential backoff up to `maxAttempts`;
 * `retryable: false` moves the job straight to `dead`.
 */
export class DeliveryError extends Error {
  constructor(message, { retryable = true, responseStatus = null, code = 'delivery_failed' } = {}) {
    super(message);
    this.name = 'DeliveryError';
    this.retryable = Boolean(retryable);
    this.responseStatus = responseStatus ?? null;
    this.code = code;
  }
}
