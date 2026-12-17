import { createHash, verify as cryptoVerify, X509Certificate } from 'node:crypto';
import {
  decodeOid,
  derBitString,
  derExplicit,
  derImplicit,
  derInt,
  derLen,
  derNull,
  derOctetString,
  derOid,
  derSeq,
  derSet,
  extractCertFields,
  parseDer,
} from './asn1.js';
import { requestTimestampToken } from './ltv.js';

const OID_DATA = '1.2.840.113549.1.7.1';
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';
const OID_CONTENT_TYPE = '1.2.840.113549.1.9.3';
const OID_MESSAGE_DIGEST = '1.2.840.113549.1.9.4';
const OID_SIGNING_CERT_V2 = '1.2.840.113549.1.9.16.2.47';
const OID_SIGNING_CERT_V1 = '1.2.840.113549.1.9.16.2.12';
const OID_SIGNATURE_TIMESTAMP_TOKEN = '1.2.840.113549.1.9.16.2.14';

const OID_SHA1 = '1.3.14.3.2.26';
const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_SHA384 = '2.16.840.1.101.3.4.2.2';
const OID_SHA512 = '2.16.840.1.101.3.4.2.3';

const OID_RSA_ENCRYPTION = '1.2.840.113549.1.1.1';
const OID_SHA256_RSA = '1.2.840.113549.1.1.11';
const OID_SHA384_RSA = '1.2.840.113549.1.1.12';
const OID_SHA512_RSA = '1.2.840.113549.1.1.13';
const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_ECDSA_SHA384 = '1.2.840.10045.4.3.3';
const OID_ECDSA_SHA512 = '1.2.840.10045.4.3.4';

const sha256 = (buf) => createHash('sha256').update(buf).digest();

function digestAlgorithmForSigAlg(sigAlg) {
  switch (sigAlg) {
    case 'rsa-sha256':
    case 'ecdsa-sha256':
      return { oid: OID_SHA256, nodeHash: 'sha256', der: derSeq(derOid(OID_SHA256), derNull()) };
    case 'ecdsa-sha384':
      return { oid: OID_SHA384, nodeHash: 'sha384', der: derSeq(derOid(OID_SHA384), derNull()) };
    case 'ecdsa-sha512':
      return { oid: OID_SHA512, nodeHash: 'sha512', der: derSeq(derOid(OID_SHA512), derNull()) };
    default:
      throw new Error(`Unsupported signature algorithm: ${sigAlg}`);
  }
}

function signatureAlgorithmDer(sigAlg) {
  switch (sigAlg) {
    case 'rsa-sha256':
      return derSeq(derOid(OID_SHA256_RSA), derNull());
    case 'ecdsa-sha256':
      return derSeq(derOid(OID_ECDSA_SHA256));
    case 'ecdsa-sha384':
      return derSeq(derOid(OID_ECDSA_SHA384));
    case 'ecdsa-sha512':
      return derSeq(derOid(OID_ECDSA_SHA512));
    default:
      throw new Error(`Unsupported signature algorithm: ${sigAlg}`);
  }
}

function cmsAttribute(oid, ...values) {
  return derSeq(derOid(oid), derSet(...values));
}

/**
 * Build a detached CAdES-BES (and optionally PAdES-B-T with RFC 3161 TSA)
 * DER ContentInfo structure for PDF `/SubFilter /ETSI.CAdES.detached`.
 */
export async function buildCadesSignature({
  signedBytes,
  signer,
  tsaUrl = '',
  tsaTimeoutMs = 5000,
  fetchImpl = fetch,
  logger = console,
}) {
  const certChainDer = await signer.getCertificateChainDer();
  if (!certChainDer.length) {
    throw new Error('Signer returned an empty certificate chain');
  }
  const leafCertDer = certChainDer[0];
  const leafFields = extractCertFields(leafCertDer);

  const sigAlg = signer.getSignatureAlgorithm();
  const digestAlg = digestAlgorithmForSigAlg(sigAlg);
  const contentDigest = createHash(digestAlg.nodeHash).update(signedBytes).digest();
  const leafCertHash = sha256(leafCertDer);

  // SigningCertificateV2 (RFC 5035): omit hashAlgorithm because SHA-256 is DEFAULT in DER
  const issuerSerial = derSeq(
    derSeq(derExplicit(4, leafFields.issuerDer)),
    leafFields.serialDer,
  );
  const essCertIdV2 = derSeq(derOctetString(leafCertHash), issuerSerial);
  const signingCertificateV2 = derSeq(derSeq(essCertIdV2));

  // CAdES signedAttrs (no signingTime attribute per ETSI EN 319 142-1 for PAdES)
  const attrContentType = cmsAttribute(OID_CONTENT_TYPE, derOid(OID_DATA));
  const attrMessageDigest = cmsAttribute(OID_MESSAGE_DIGEST, derOctetString(contentDigest));
  const attrSigningCertV2 = cmsAttribute(OID_SIGNING_CERT_V2, signingCertificateV2);

  // DER SET sorts attributes; SignerInfo stores [0] IMPLICIT with the exact same sorted body bytes.
  const signedAttrsSortedSet = derSet(attrContentType, attrMessageDigest, attrSigningCertV2);
  const signedAttrsBody = parseDer(signedAttrsSortedSet).content;
  const signedAttrsImplicit = derImplicit(0, true, signedAttrsBody);

  const signatureBytes = Buffer.from(await signer.sign(signedAttrsSortedSet));

  // Optional RFC 3161 TSA timestamp (PAdES-B-T)
  let tsaTokenDer = null;
  let unsignedAttrsImplicit = null;
  if (tsaUrl) {
    try {
      const tst = await requestTimestampToken({
        signatureBytes,
        tsaUrl,
        timeoutMs: tsaTimeoutMs,
        fetchImpl,
      });
      tsaTokenDer = tst.tokenDer;
      const attrTst = cmsAttribute(OID_SIGNATURE_TIMESTAMP_TOKEN, tsaTokenDer);
      const unsignedBody = parseDer(derSet(attrTst)).content;
      unsignedAttrsImplicit = derImplicit(1, true, unsignedBody);
    } catch (err) {
      logger?.warn?.(`[pdf-signing] TSA timestamp failed (${tsaUrl}), falling back to PAdES-B-B: ${err.message}`);
    }
  }

  const issuerAndSerialNumber = derSeq(leafFields.issuerDer, leafFields.serialDer);
  const signerInfo = derSeq(
    derInt(1),
    issuerAndSerialNumber,
    digestAlg.der,
    signedAttrsImplicit,
    signatureAlgorithmDer(sigAlg),
    derOctetString(signatureBytes),
    ...(unsignedAttrsImplicit ? [unsignedAttrsImplicit] : []),
  );

  const encapContentInfo = derSeq(derOid(OID_DATA));
  const certificatesImplicit = derImplicit(0, true, ...certChainDer);

  const signedData = derSeq(
    derInt(1),
    derSet(digestAlg.der),
    encapContentInfo,
    certificatesImplicit,
    derSet(signerInfo),
  );

  const cmsDer = derSeq(derOid(OID_SIGNED_DATA), derExplicit(0, signedData));
  return { cmsDer, tsaTokenDer, certChainDer };
}

function resolveDigestAlgorithmFromOid(oid) {
  switch (oid) {
    case OID_SHA1:
      return 'sha1';
    case OID_SHA256:
      return 'sha256';
    case OID_SHA384:
      return 'sha384';
    case OID_SHA512:
      return 'sha512';
    default:
      return null;
  }
}

function resolveVerifyHashAlg(sigAlgOid, digestAlgOid) {
  switch (sigAlgOid) {
    case OID_SHA256_RSA:
    case OID_ECDSA_SHA256:
      return 'RSA-SHA256'.replace('RSA-', sigAlgOid === OID_ECDSA_SHA256 ? '' : 'RSA-');
    case OID_SHA384_RSA:
    case OID_ECDSA_SHA384:
      return sigAlgOid === OID_ECDSA_SHA384 ? 'SHA384' : 'RSA-SHA384';
    case OID_SHA512_RSA:
    case OID_ECDSA_SHA512:
      return sigAlgOid === OID_ECDSA_SHA512 ? 'SHA512' : 'RSA-SHA512';
    case OID_RSA_ENCRYPTION:
    default: {
      const d = resolveDigestAlgorithmFromOid(digestAlgOid);
      return d ? d.toUpperCase() : null;
    }
  }
}

/**
 * Cryptographically verify a detached CAdES/CMS DER signature against the exact PDF ByteRange bytes.
 */
export function verifyCmsSignature(cmsDer, signedBytes) {
  const baseFail = (error, extra = {}) => ({
    valid: false,
    digestMatch: false,
    signatureValid: false,
    signingCertV2Valid: null,
    hasTimestamp: false,
    signerSubject: null,
    signerIssuer: null,
    certSerialNumber: null,
    certFingerprint256: null,
    certValidFrom: null,
    certValidTo: null,
    chainLength: 0,
    error,
    ...extra,
  });

  try {
    const contentInfo = parseDer(cmsDer);
    const contentTypeNode = contentInfo.children?.[0];
    if (contentInfo.tag !== 0x30 || contentTypeNode?.tag !== 0x06 || decodeOid(contentTypeNode.content) !== OID_SIGNED_DATA) {
      return baseFail('CMS ContentInfo is not SignedData');
    }
    const signedData = contentInfo.children?.[1]?.children?.[0];
    if (!signedData || signedData.tag !== 0x30 || !signedData.children?.length) {
      return baseFail('Malformed CMS SignedData');
    }

    const certSetNode = signedData.children.find((c) => c.tag === 0xa0);
    const certDers = (certSetNode?.children || []).filter((c) => c.tag === 0x30).map((c) => Buffer.from(c.raw));
    if (!certDers.length) {
      return baseFail('No certificates embedded in SignedData');
    }

    // signerInfos SET OF SignerInfo is the last child
    const signerInfosNode = [...signedData.children].reverse().find((c) => c.tag === 0x31);
    const signerInfo = signerInfosNode?.children?.[0];
    if (!signerInfo || signerInfo.tag !== 0x30 || !signerInfo.children?.length) {
      return baseFail('Missing SignerInfo in SignedData');
    }

    const siChildren = signerInfo.children;
    const versionNode = siChildren[0];
    const sidNode = siChildren[1];
    const digestAlgNode = siChildren[2];
    if (!versionNode || !sidNode || !digestAlgNode) {
      return baseFail('Incomplete SignerInfo structure');
    }

    const digestAlgOid = digestAlgNode.children?.[0]?.tag === 0x06 ? decodeOid(digestAlgNode.children[0].content) : null;
    const digestName = resolveDigestAlgorithmFromOid(digestAlgOid);
    if (!digestName) {
      return baseFail(`Unsupported digest algorithm OID: ${digestAlgOid}`);
    }

    let cursor = 3;
    const signedAttrsNode = siChildren[cursor]?.tag === 0xa0 ? siChildren[cursor++] : null;
    const sigAlgNode = siChildren[cursor++];
    const sigValueNode = siChildren[cursor++];
    const unsignedAttrsNode = siChildren[cursor]?.tag === 0xa1 ? siChildren[cursor] : null;

    if (!signedAttrsNode || !sigAlgNode || !sigValueNode || sigValueNode.tag !== 0x04) {
      return baseFail('SignerInfo missing signedAttrs, signatureAlgorithm, or signature OCTET STRING');
    }

    // Match signer certificate via IssuerAndSerialNumber (SEQUENCE)
    let matchedCertDer = null;
    if (sidNode.tag === 0x30 && sidNode.children?.length >= 2) {
      const targetIssuer = sidNode.children[0].raw;
      const targetSerial = sidNode.children[1].content;
      for (const cDer of certDers) {
        try {
          const cf = extractCertFields(cDer);
          if (cf.issuerDer.equals(targetIssuer) && cf.serialContent.equals(targetSerial)) {
            matchedCertDer = cDer;
            break;
          }
        } catch {
          // ignore unparseable cert
        }
      }
    }
    if (!matchedCertDer) {
      return baseFail('Signer certificate not found in SignedData certificates', { chainLength: certDers.length });
    }

    const x509 = new X509Certificate(matchedCertDer);

    // Inspect signed attributes
    let attrDigest = null;
    let attrContentType = null;
    let essCertNode = null;
    let essVersion = 0;

    for (const attr of signedAttrsNode.children || []) {
      const oidNode = attr.children?.[0];
      const valSet = attr.children?.[1];
      if (!oidNode || oidNode.tag !== 0x06 || !valSet?.children?.length) continue;
      const oid = decodeOid(oidNode.content);
      const firstVal = valSet.children[0];
      if (oid === OID_CONTENT_TYPE && firstVal.tag === 0x06) {
        attrContentType = decodeOid(firstVal.content);
      } else if (oid === OID_MESSAGE_DIGEST && firstVal.tag === 0x04) {
        attrDigest = Buffer.from(firstVal.content);
      } else if (oid === OID_SIGNING_CERT_V2 && firstVal.tag === 0x30) {
        essCertNode = firstVal.children?.[0]?.children?.[0] || null;
        essVersion = 2;
      } else if (oid === OID_SIGNING_CERT_V1 && !essCertNode && firstVal.tag === 0x30) {
        essCertNode = firstVal.children?.[0]?.children?.[0] || null;
        essVersion = 1;
      }
    }

    const actualDigest = createHash(digestName).update(signedBytes).digest();
    const digestMatch = Boolean(attrDigest && attrDigest.equals(actualDigest));

    // Check SigningCertificateV2 / SigningCertificateV1 if present
    let signingCertV2Valid = null;
    if (essCertNode && essCertNode.tag === 0x30 && essCertNode.children?.length) {
      if (essVersion === 2) {
        const c0 = essCertNode.children[0];
        let hashAlg = 'sha256';
        let certHashNode = c0;
        if (c0.tag === 0x30 && c0.children?.[0]?.tag === 0x06) {
          hashAlg = resolveDigestAlgorithmFromOid(decodeOid(c0.children[0].content)) || '';
          certHashNode = essCertNode.children[1];
        }
        signingCertV2Valid = Boolean(
          hashAlg &&
            certHashNode?.tag === 0x04 &&
            createHash(hashAlg).update(matchedCertDer).digest().equals(certHashNode.content),
        );
      } else if (essVersion === 1) {
        const certHashNode = essCertNode.children[0];
        signingCertV2Valid = Boolean(
          certHashNode?.tag === 0x04 &&
            createHash('sha1').update(matchedCertDer).digest().equals(certHashNode.content),
        );
      }
    }

    // Reconstruct SET OF Attribute (`0x31`) over the exact encoded signedAttrs bytes
    const setToVerify = Buffer.concat([
      Buffer.from([0x31]),
      derLen(signedAttrsNode.content.length),
      signedAttrsNode.content,
    ]);
    const sigAlgOid = sigAlgNode.children?.[0]?.tag === 0x06 ? decodeOid(sigAlgNode.children[0].content) : '';
    const verifyHash = resolveVerifyHashAlg(sigAlgOid, digestAlgOid);
    const signatureValid = Boolean(
      verifyHash && cryptoVerify(verifyHash, setToVerify, x509.publicKey, sigValueNode.content),
    );

    let hasTimestamp = false;
    if (unsignedAttrsNode?.children) {
      for (const uAttr of unsignedAttrsNode.children) {
        const oidNode = uAttr.children?.[0];
        if (oidNode?.tag === 0x06 && decodeOid(oidNode.content) === OID_SIGNATURE_TIMESTAMP_TOKEN) {
          hasTimestamp = Boolean(uAttr.children?.[1]?.children?.length);
        }
      }
    }

    const contentTypeOk = !attrContentType || attrContentType === OID_DATA;
    const certBindOk = signingCertV2Valid !== false;
    const valid = Boolean(contentTypeOk && digestMatch && signatureValid && certBindOk);

    return {
      valid,
      digestMatch,
      signatureValid,
      signingCertV2Valid,
      hasTimestamp,
      signerSubject: x509.subject,
      signerIssuer: x509.issuer,
      certSerialNumber: x509.serialNumber,
      certFingerprint256: x509.fingerprint256,
      certValidFrom: x509.validFrom,
      certValidTo: x509.validTo,
      chainLength: certDers.length,
      error: valid ? null : !digestMatch ? 'Document ByteRange digest mismatch' : !signatureValid ? 'Cryptographic signature verification failed' : 'SigningCertificateV2 mismatch',
    };
  } catch (err) {
    return baseFail(err.message || 'Invalid CMS signature structure');
  }
}

// Keep unused imports suppressed cleanly if any: derBitString is exported cleanly from asn1 for callers
export { derBitString };
