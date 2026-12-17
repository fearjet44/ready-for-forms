import { createHash, randomBytes } from 'node:crypto';
import {
  derBoolean,
  derInt,
  derNull,
  derOctetString,
  derOid,
  derSeq,
  extractCertFields,
  extractCertRevocationUrls,
  parseDer,
} from './asn1.js';

const OID_SHA256 = '2.16.840.1.101.3.4.2.1';
const OID_SHA1 = '1.3.14.3.2.26';
const OID_SIGNED_DATA = '1.2.840.113549.1.7.2';

const sha1 = (buf) => createHash('sha1').update(buf).digest();
const sha256 = (buf) => createHash('sha256').update(buf).digest();

function parseDerBigInt(intNode) {
  let acc = 0n;
  for (const byte of intNode.content) {
    acc = (acc << 8n) | BigInt(byte);
  }
  return acc;
}

/**
 * Request an RFC 3161 TimeStampToken over `signatureBytes` from an HTTP(S) TSA endpoint.
 */
export async function requestTimestampToken({
  signatureBytes,
  tsaUrl,
  timeoutMs = 5000,
  fetchImpl = fetch,
}) {
  if (!tsaUrl) throw new Error('TSA URL is required');
  const digest = sha256(signatureBytes);
  const nonceBytes = randomBytes(8);
  nonceBytes[0] &= 0x7f; // Ensure positive 64-bit integer
  if (nonceBytes[0] === 0) nonceBytes[0] = 0x01;
  const nonceHex = nonceBytes.toString('hex');

  const messageImprint = derSeq(derSeq(derOid(OID_SHA256), derNull()), derOctetString(digest));
  const reqDer = derSeq(
    derInt(1),
    messageImprint,
    derInt(BigInt(`0x${nonceHex}`)),
    derBoolean(true),
  );

  const res = await fetchImpl(tsaUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/timestamp-query',
      Accept: 'application/timestamp-reply',
    },
    body: reqDer,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`TSA HTTP error ${res.status}`);
  }
  const respBuf = Buffer.from(await res.arrayBuffer());
  const resp = parseDer(respBuf);
  if (resp.tag !== 0x30 || !resp.children?.length) {
    throw new Error('Invalid RFC 3161 TimeStampResp ASN.1 structure');
  }
  const statusInfo = resp.children[0];
  const pkiStatusNode = statusInfo?.children?.[0];
  if (!pkiStatusNode || pkiStatusNode.tag !== 0x02) {
    throw new Error('Missing PKIStatus in TSA response');
  }
  const pkiStatus = parseDerBigInt(pkiStatusNode);
  if (pkiStatus !== 0n && pkiStatus !== 1n) {
    throw new Error(`TSA rejected timestamp request (PKIStatus=${pkiStatus})`);
  }
  const tokenNode = resp.children[1];
  if (!tokenNode) {
    throw new Error('TSA response granted without timeStampToken');
  }
  return { tokenDer: Buffer.from(tokenNode.raw) };
}

/**
 * Extract DER-encoded X.509 certificates embedded inside a CMS ContentInfo (e.g. a TSA token).
 */
export function extractCertsFromCmsContentInfo(cmsDer) {
  const out = [];
  try {
    const contentInfo = parseDer(cmsDer);
    const oidNode = contentInfo.children?.[0];
    if (!oidNode || oidNode.tag !== 0x06) return out;
    // Check signedData OID bytes match 1.2.840.113549.1.7.2
    if (!oidNode.raw.equals(derOid(OID_SIGNED_DATA))) return out;
    const explicit0 = contentInfo.children?.[1];
    const signedData = explicit0?.children?.[0];
    if (!signedData?.children) return out;
    const certsTag = signedData.children.find((c) => c.tag === 0xa0);
    if (!certsTag?.children) return out;
    for (const cert of certsTag.children) {
      if (cert.tag === 0x30) out.push(Buffer.from(cert.raw));
    }
  } catch {
    return out;
  }
  return out;
}

function buildOcspRequestDer(certFields, issuerFields) {
  const certId = derSeq(
    derSeq(derOid(OID_SHA1), derNull()),
    derOctetString(sha1(issuerFields.subjectDer)),
    derOctetString(sha1(issuerFields.spkiBitString)),
    certFields.serialDer,
  );
  const request = derSeq(certId);
  const tbsRequest = derSeq(derSeq(request));
  return derSeq(tbsRequest);
}

function parseCrlBody(buf) {
  const text = buf.toString('utf8');
  const m = /-----BEGIN X509 CRL-----([\s\S]+?)-----END X509 CRL-----/.exec(text);
  const der = m ? Buffer.from(m[1].replace(/\s+/g, ''), 'base64') : buf;
  const parsed = parseDer(der);
  if (parsed.tag !== 0x30) throw new Error('Invalid CRL ASN.1 sequence');
  return Buffer.from(parsed.raw);
}

/**
 * Collect OCSP responses and CRLs for the signing chain (and optional TSA chain)
 * for PAdES-B-LT `/DSS` embedding. Always fails gracefully on network errors so
 * temporary responder outages do not block document signing.
 */
export async function collectLtvData({
  certChainDer = [],
  tsaTokenDer = null,
  timeoutMs = 5000,
  fetchImpl = fetch,
  logger = console,
} = {}) {
  const ocsps = [];
  const crls = [];
  const seenCerts = new Set();
  const allCerts = [];
  const extraCerts = [];

  const pushCert = (der, isExtra = false) => {
    const buf = Buffer.from(der);
    const fp = sha256(buf).toString('hex');
    if (seenCerts.has(fp)) return;
    seenCerts.add(fp);
    allCerts.push(buf);
    if (isExtra) extraCerts.push(buf);
  };

  for (const c of certChainDer) pushCert(c, false);
  if (tsaTokenDer) {
    for (const c of extractCertsFromCmsContentInfo(tsaTokenDer)) pushCert(c, true);
  }

  const parsedByCert = [];
  const bySubjectHex = new Map();
  for (const certDer of allCerts) {
    try {
      const fields = extractCertFields(certDer);
      parsedByCert.push({ certDer, fields });
      const subjHex = fields.subjectDer.toString('hex');
      if (!bySubjectHex.has(subjHex)) bySubjectHex.set(subjHex, fields);
    } catch {
      // Ignore malformed extra certificates
    }
  }

  const seenOcspUrls = new Set();
  const seenCrlUrls = new Set();

  for (const { certDer, fields } of parsedByCert) {
    const { ocspUrls, crlUrls } = extractCertRevocationUrls(certDer);
    if (!ocspUrls.length && !crlUrls.length) continue;

    const isSelfIssued = fields.issuerDer.equals(fields.subjectDer);
    const issuerFields = isSelfIssued ? null : bySubjectHex.get(fields.issuerDer.toString('hex')) || null;

    let gotOcsp = false;
    if (issuerFields && ocspUrls.length) {
      const ocspReqDer = buildOcspRequestDer(fields, issuerFields);
      for (const ocspUrl of ocspUrls) {
        const key = `${ocspUrl}:${fields.serialDer.toString('hex')}`;
        if (seenOcspUrls.has(key)) continue;
        seenOcspUrls.add(key);
        try {
          const res = await fetchImpl(ocspUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/ocsp-request',
              Accept: 'application/ocsp-response',
            },
            body: ocspReqDer,
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) continue;
          const respDer = Buffer.from(await res.arrayBuffer());
          const parsedResp = parseDer(respDer);
          // OCSPResponseStatus ::= ENUMERATED { successful (0), ... } -> tag 0x0a
          const statusNode = parsedResp.children?.[0];
          if (parsedResp.tag === 0x30 && statusNode?.tag === 0x0a && statusNode.content[0] === 0) {
            ocsps.push(Buffer.from(parsedResp.raw));
            gotOcsp = true;
            break;
          }
        } catch (err) {
          logger?.warn?.(`[pdf-signing] OCSP lookup failed (${ocspUrl}): ${err.message}`);
        }
      }
    }

    if (!gotOcsp && crlUrls.length) {
      for (const crlUrl of crlUrls) {
        if (seenCrlUrls.has(crlUrl)) continue;
        seenCrlUrls.add(crlUrl);
        try {
          const res = await fetchImpl(crlUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (!res.ok) continue;
          const crlBuf = Buffer.from(await res.arrayBuffer());
          crls.push(parseCrlBody(crlBuf));
          break;
        } catch (err) {
          logger?.warn?.(`[pdf-signing] CRL fetch failed (${crlUrl}): ${err.message}`);
        }
      }
    }
  }

  return { certs: extraCerts, ocsps, crls };
}
