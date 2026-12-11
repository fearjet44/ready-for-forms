import { deliverEmail, EMAIL_ADAPTER_META, validateEmailConfig } from './email.js';
import { deliverWebhook, validateWebhookConfig, validateWebhookSecretInput, WEBHOOK_ADAPTER_META } from './webhook.js';

export const ADAPTERS = Object.freeze({
  email: Object.freeze({
    meta: EMAIL_ADAPTER_META,
    validateConfig: validateEmailConfig,
    validateSecret: () => null,
    deliver: deliverEmail,
  }),
  webhook: Object.freeze({
    meta: WEBHOOK_ADAPTER_META,
    validateConfig: validateWebhookConfig,
    validateSecret: validateWebhookSecretInput,
    deliver: deliverWebhook,
  }),
});

export function getAdapter(name) {
  const key = String(name || '').trim().toLowerCase();
  const adapter = ADAPTERS[key];
  if (!adapter) {
    throw Object.assign(new Error(`Unsupported delivery adapter "${name}"`), { status: 400, expose: true });
  }
  return adapter;
}

export function listAdapterMetadata() {
  return Object.values(ADAPTERS).map((a) => a.meta);
}
