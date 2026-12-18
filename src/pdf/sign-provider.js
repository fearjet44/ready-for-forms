import { createPrivateKey, createPublicKey, sign as cryptoSign, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/**
 * Parse one or more PEM-encoded X.509 certificates into X509Certificate instances and DER buffers.
 */
export function parsePemCertificates(pemText) {
  const blocks = String(pemText ?? '').match(PEM_CERT_RE) || [];
  if (!blocks.length) {
    throw new Error('No PEM certificate blocks found');
  }
  return blocks.map((block) => {
    const x509 = new X509Certificate(block);
    return { x509, der: Buffer.from(x509.raw) };
  });
}

function readPemInput({ pem, filePath, label }) {
  if (pem) return pem;
  if (!filePath) return '';
  try {
    return readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Could not read ${label} from "${filePath}": ${err.message}`);
  }
}

function extractSubjectCommonName(subject) {
  const s = String(subject || '');
  const lines = s.split(/\r?\n/);
  for (const line of lines) {
    const m = /^CN\s*=\s*(.+)$/i.exec(line.trim());
    if (m) return m[1].trim();
  }
  return '';
}

function resolveSignatureAlgorithm(privateKey) {
  const keyType = privateKey.asymmetricKeyType;
  if (keyType === 'rsa') {
    return { signatureAlgorithm: 'rsa-sha256', hashAlg: 'RSA-SHA256', keyType: 'rsa' };
  }
  if (keyType === 'ec') {
    const curve = privateKey.asymmetricKeyDetails?.namedCurve || '';
    if (curve === 'prime256v1' || curve === 'P-256') {
      return { signatureAlgorithm: 'ecdsa-sha256', hashAlg: 'SHA256', keyType: 'ec-p256' };
    }
    if (curve === 'secp384r1' || curve === 'P-384') {
      return { signatureAlgorithm: 'ecdsa-sha384', hashAlg: 'SHA384', keyType: 'ec-p384' };
    }
    if (curve === 'secp521r1' || curve === 'P-521') {
      return { signatureAlgorithm: 'ecdsa-sha512', hashAlg: 'SHA512', keyType: 'ec-p521' };
    }
    throw new Error(`Unsupported EC curve "${curve || 'unknown'}" (expected P-256, P-384, or P-521)`);
  }
  throw new Error(`Unsupported signing key type "${keyType}" (expected RSA or ECDSA)`);
}

function buildDisabledSigner({ required = false, invalid = false, invalidReason = null, message = null } = {}) {
  const unavailableError = () =>
    Object.assign(new Error(message || invalidReason || 'PDF certifying signature is required but not configured'), {
      status: 503,
      code: 'pdf_signing_unavailable',
      expose: true,
    });
  return {
    invalid,
    invalidReason,
    message,
    isEnabled: () => false,
    isRequired: () => Boolean(required),
    getMetadata: () => ({ enabled: false, required: Boolean(required), invalid, invalidReason }),
    getCertificateChainDer: async () => {
      throw unavailableError();
    },
    getSignatureAlgorithm: () => {
      throw unavailableError();
    },
    sign: async () => {
      throw unavailableError();
    },
  };
}

/**
 * Create a pluggable PAdES PDF signer backed by PEM cert/chain/key configuration.
 * Never throws during construction on invalid config; sets `.invalid` + `.invalidReason`
 * so startup or required signing can fail closed cleanly.
 */
export function createPdfSigner(pdfSigningConfig = {}, { logger = console } = {}) {
  const cfg = pdfSigningConfig || {};
  const required = Boolean(cfg.required);
  const hasCertInput = Boolean(cfg.certPem || cfg.certPath);
  const hasKeyInput = Boolean(cfg.keyPem || cfg.keyPath);

  if (cfg.tsaUrlInvalid) {
    logger?.warn?.('[pdf-signing] PDF_SIGNING_TSA_URL must be an http:// or https:// URL; TSA timestamping disabled.');
  }

  if (!hasCertInput && !hasKeyInput) {
    return buildDisabledSigner({ required, invalid: false, invalidReason: null });
  }
  if (!hasCertInput || !hasKeyInput) {
    const reason = 'incomplete_config';
    const msg = 'Both certificate (PDF_SIGNING_CERT_PEM/PATH) and private key (PDF_SIGNING_KEY_PEM/PATH) are required';
    logger?.error?.(`[pdf-signing] ${msg}`);
    return buildDisabledSigner({ required, invalid: true, invalidReason: reason, message: msg });
  }

  let certBlocks;
  let extraChainBlocks = [];
  let privateKey;
  let algInfo;

  try {
    const certPem = readPemInput({ pem: cfg.certPem, filePath: cfg.certPath, label: 'signing certificate' });
    certBlocks = parsePemCertificates(certPem);
    if (cfg.chainPem || cfg.chainPath) {
      const chainPem = readPemInput({ pem: cfg.chainPem, filePath: cfg.chainPath, label: 'certificate chain' });
      extraChainBlocks = parsePemCertificates(chainPem);
    }
    const keyPem = readPemInput({ pem: cfg.keyPem, filePath: cfg.keyPath, label: 'signing private key' });
    privateKey = createPrivateKey({
      key: keyPem,
      ...(cfg.keyPassphrase ? { passphrase: cfg.keyPassphrase } : {}),
    });
    algInfo = resolveSignatureAlgorithm(privateKey);
  } catch (err) {
    const msg = err.message || 'Invalid PDF signing certificate or key configuration';
    logger?.error?.(`[pdf-signing] ${msg}`);
    return buildDisabledSigner({ required, invalid: true, invalidReason: 'invalid_pem_or_key', message: msg });
  }

  const leaf = certBlocks[0].x509;
  const leafSpki = leaf.publicKey.export({ type: 'spki', format: 'der' });
  const keySpki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (!leafSpki.equals(keySpki)) {
    const msg = 'Signing private key public key does not match leaf certificate public key';
    logger?.error?.(`[pdf-signing] ${msg}`);
    return buildDisabledSigner({ required, invalid: true, invalidReason: 'key_cert_mismatch', message: msg });
  }

  const seenFingerprints = new Set();
  const chainDer = [];
  for (const item of [...certBlocks, ...extraChainBlocks]) {
    if (seenFingerprints.has(item.x509.fingerprint256)) continue;
    seenFingerprints.add(item.x509.fingerprint256);
    chainDer.push(item.der);
  }

  const leafCn = extractSubjectCommonName(leaf.subject);
  const metadata = Object.freeze({
    enabled: true,
    required,
    invalid: false,
    invalidReason: null,
    subject: leaf.subject,
    issuer: leaf.issuer,
    serialNumber: leaf.serialNumber,
    fingerprint256: leaf.fingerprint256,
    validFrom: leaf.validFrom,
    validTo: leaf.validTo,
    keyType: algInfo.keyType,
    signatureAlgorithm: algInfo.signatureAlgorithm,
    signerName: cfg.name || leafCn || 'Ready 4 Forms',
    reason: cfg.reason || 'Certified by Ready 4 Forms',
    reasonExplicit: Boolean(
      cfg.reasonExplicit ?? (typeof cfg.reason === 'string' && cfg.reason.trim() && cfg.reason.trim() !== 'Certified by Ready 4 Forms'),
    ),
    location: cfg.location || '',
    contactInfo: cfg.contactInfo || '',
    tsaUrl: cfg.tsaUrlInvalid ? '' : cfg.tsaUrl || '',
    tsaTimeoutMs: cfg.tsaTimeoutMs || 5000,
    ltvEnabled: cfg.ltvEnabled !== false,
    ltvTimeoutMs: cfg.ltvTimeoutMs || 5000,
    chainLength: chainDer.length,
  });

  return {
    invalid: false,
    invalidReason: null,
    isEnabled: () => true,
    isRequired: () => required,
    getMetadata: () => metadata,
    getCertificateChainDer: async () => chainDer.map((b) => Buffer.from(b)),
    getSignatureAlgorithm: () => algInfo.signatureAlgorithm,
    sign: async (dataToSign) => {
      const alg = algInfo.hashAlg === 'RSA-SHA256' ? 'RSA-SHA256' : algInfo.hashAlg;
      return Buffer.from(cryptoSign(alg, dataToSign, privateKey));
    },
  };
}
