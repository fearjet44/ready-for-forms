import { createHash } from 'node:crypto';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';
import { parseDer } from './asn1.js';
import { buildCadesSignature, verifyCmsSignature } from './cms.js';
import { collectLtvData } from './ltv.js';

const PLACEHOLDER_HEX_LEN = 32768; // 16 KiB DER capacity (fits CMS + full chain + TSA token)
const BR_P1 = 1111111111;
const BR_P2 = 2222222222;
const BR_P3 = 3333333333;

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

export function formatPdfDate(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `D:${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}+00'00'`
  );
}

function unescapePdfLiteral(raw) {
  if (raw == null) return null;
  return String(raw).replace(/\\([()\\nrtbf]|[0-7]{1,3})/g, (_m, esc) => {
    if (esc === '(' || esc === ')' || esc === '\\') return esc;
    if (esc === 'n') return '\n';
    if (esc === 'r') return '\r';
    if (esc === 't') return '\t';
    if (esc === 'b') return '\b';
    if (esc === 'f') return '\f';
    if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
    return esc;
  });
}

function readPdfLiteralString(text, openParenIdx) {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    i++;
  }
  return depth === 0 ? { end: i, inner: text.slice(openParenIdx + 1, i - 1) } : null;
}

function extractPdfDictLiteral(sigRegion, key) {
  const m = new RegExp(`/${key}\\s*\\(`).exec(sigRegion);
  if (!m) return null;
  const parsed = readPdfLiteralString(sigRegion, m.index + m[0].length - 1);
  return parsed ? unescapePdfLiteral(parsed.inner) : null;
}

/**
 * Locate the matching closing `>>` for the PDF dictionary starting at `openPos` (`<<`).
 * Handles nested `<< ... >>`, literal strings `(...)`, and hex strings `<...>`.
 */
function findMatchingDictEnd(text, openPos) {
  let depth = 0;
  let i = openPos;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (ch === '(') {
      const parsed = readPdfLiteralString(text, i);
      i = parsed ? parsed.end : n;
      continue;
    }
    if (ch === '<') {
      if (text[i + 1] === '<') {
        depth++;
        i += 2;
        continue;
      }
      i++;
      while (i < n && text[i] !== '>') i++;
      i++;
      continue;
    }
    if (ch === '>' && text[i + 1] === '>') {
      depth--;
      i += 2;
      if (depth === 0) return i - 2;
      continue;
    }
    i++;
  }
  return -1;
}

function findObjectDictSpan(latin1, objNum, objGen) {
  const re = new RegExp(`(?:^|[\\r\\n])${objNum}\\s+${objGen}\\s+obj\\b`, 'g');
  let lastMatch = null;
  let m;
  while ((m = re.exec(latin1)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return null;
  const bodyStart = lastMatch.index + lastMatch[0].length;
  const dictStart = latin1.indexOf('<<', bodyStart);
  if (dictStart < 0) return null;
  const dictEnd = findMatchingDictEnd(latin1, dictStart);
  if (dictEnd < 0) return null;
  return { dictText: latin1.slice(dictStart, dictEnd + 2) };
}

function formatXrefEntry(offset, gen = 0, flag = 'n') {
  return `${String(offset).padStart(10, '0')} ${String(gen).padStart(5, '0')} ${flag} \n`;
}

/**
 * Append a PAdES-B-LT `/DSS` (Document Security Store) incremental PDF update
 * carrying embedded certificates, OCSP responses, and CRLs without altering signed bytes.
 */
export function appendDssIncrementalUpdate(signedPdfBuf, { certs = [], ocsps = [], crls = [] } = {}) {
  const uniqueCerts = [];
  const seen = new Set();
  for (const c of certs) {
    const b = Buffer.from(c);
    const h = sha256Hex(b);
    if (!seen.has(h)) {
      seen.add(h);
      uniqueCerts.push(b);
    }
  }
  const uniqueOcsps = (ocsps || []).map((o) => Buffer.from(o));
  const uniqueCrls = (crls || []).map((c) => Buffer.from(c));
  if (!uniqueOcsps.length && !uniqueCrls.length) {
    return Buffer.from(signedPdfBuf);
  }

  const tailSliceStart = Math.max(0, signedPdfBuf.length - 4096);
  const tailText = signedPdfBuf.subarray(tailSliceStart).toString('latin1');
  const sxMatches = [...tailText.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  if (!sxMatches.length) {
    throw new Error('Cannot append DSS: missing startxref in signed PDF');
  }
  const prevStartXref = Number(sxMatches[sxMatches.length - 1][1]);

  const trailerMatches = [...tailText.matchAll(/trailer\s*<<([\s\S]*?)>>\s*startxref/g)];
  if (!trailerMatches.length) {
    throw new Error('Cannot append DSS: missing trailer dictionary in signed PDF');
  }
  const trailerBody = trailerMatches[trailerMatches.length - 1][1];
  const sizeMatch = /\/Size\s+(\d+)/.exec(trailerBody);
  const rootMatch = /\/Root\s+(\d+)\s+(\d+)\s+R/.exec(trailerBody);
  const infoMatch = /\/Info\s+(\d+)\s+(\d+)\s+R/.exec(trailerBody);
  if (!sizeMatch || !rootMatch) {
    throw new Error('Cannot append DSS: trailer missing /Size or /Root');
  }
  const prevSize = Number(sizeMatch[1]);
  const rootNum = Number(rootMatch[1]);
  const rootGen = Number(rootMatch[2]);
  const infoRef = infoMatch ? `${infoMatch[1]} ${infoMatch[2]} R` : null;

  const fullLatin1 = signedPdfBuf.toString('latin1');
  const catalogSpan = findObjectDictSpan(fullLatin1, rootNum, rootGen);
  if (!catalogSpan) {
    throw new Error(`Cannot append DSS: Catalog object ${rootNum} ${rootGen} not found`);
  }

  const chunks = [];
  let cursor = signedPdfBuf.length;
  if (signedPdfBuf[signedPdfBuf.length - 1] !== 0x0a) {
    const nl = Buffer.from('\n', 'latin1');
    chunks.push(nl);
    cursor += nl.length;
  }

  const pushChunk = (buf) => {
    chunks.push(buf);
    cursor += buf.length;
  };

  let nextObj = prevSize;
  const newOffsets = [];

  const appendStreamObj = (rawBytes) => {
    const objNum = nextObj++;
    newOffsets.push({ objNum, offset: cursor });
    pushChunk(Buffer.from(`${objNum} 0 obj\n<< /Length ${rawBytes.length} >>\nstream\n`, 'latin1'));
    pushChunk(rawBytes);
    pushChunk(Buffer.from('\nendstream\nendobj\n', 'latin1'));
    return `${objNum} 0 R`;
  };

  const certRefs = uniqueCerts.map(appendStreamObj);
  const ocspRefs = uniqueOcsps.map(appendStreamObj);
  const crlRefs = uniqueCrls.map(appendStreamObj);

  const dssObjNum = nextObj++;
  newOffsets.push({ objNum: dssObjNum, offset: cursor });
  const dssLines = ['<<', '/Type /DSS'];
  if (certRefs.length) dssLines.push(`/Certs [${certRefs.join(' ')}]`);
  if (ocspRefs.length) dssLines.push(`/OCSPs [${ocspRefs.join(' ')}]`);
  if (crlRefs.length) dssLines.push(`/CRLs [${crlRefs.join(' ')}]`);
  dssLines.push('>>');
  pushChunk(Buffer.from(`${dssObjNum} 0 obj\n${dssLines.join('\n')}\nendobj\n`, 'latin1'));

  const strippedCatalog = catalogSpan.dictText.replace(/\s*\/DSS\s+\d+\s+\d+\s+R\b/, '');
  const updatedCatalogDict = `${strippedCatalog.slice(0, -2)}\n/DSS ${dssObjNum} 0 R\n>>`;
  const rootOffset = cursor;
  pushChunk(Buffer.from(`${rootNum} ${rootGen} obj\n${updatedCatalogDict}\nendobj\n`, 'latin1'));

  const xrefOffset = cursor;
  const newSize = nextObj;
  const xrefLines = [
    'xref\n',
    `${rootNum} 1\n`,
    formatXrefEntry(rootOffset, rootGen, 'n'),
    `${prevSize} ${newOffsets.length}\n`,
    ...newOffsets.map((o) => formatXrefEntry(o.offset, 0, 'n')),
    'trailer\n',
    '<<\n',
    `/Size ${newSize}\n`,
    `/Root ${rootNum} ${rootGen} R\n`,
    ...(infoRef ? [`/Info ${infoRef}\n`] : []),
    `/Prev ${prevStartXref}\n`,
    '>>\n',
    'startxref\n',
    `${xrefOffset}\n`,
    '%%EOF\n',
  ];
  pushChunk(Buffer.from(xrefLines.join(''), 'latin1'));

  return Buffer.concat([signedPdfBuf, ...chunks]);
}

export const DEFAULT_PDF_SIGNING_REASON = 'Certified by Ready 4 Forms';

/**
 * Resolve the PAdES certifying signature /Reason.
 * Explicit `reason` or `PDF_SIGNING_REASON` wins (supporting `{tenant}` placeholder).
 * Otherwise defaults to `Certified by Ready 4 Forms for <tenant>` when a workspace name is set.
 */
export function resolvePdfSigningReason({ reason, meta = {}, tenantName = null } = {}) {
  const cleanTenant = typeof tenantName === 'string' && tenantName.trim() ? tenantName.trim() : '';
  const interpolate = (tmpl) =>
    String(tmpl)
      .replace(/\{tenant\}/gi, () => cleanTenant)
      .replace(/\s+for\s*$/i, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

  if (typeof reason === 'string' && reason.trim()) {
    return (interpolate(reason) || DEFAULT_PDF_SIGNING_REASON).slice(0, 240);
  }
  const configuredReason = typeof meta?.reason === 'string' ? meta.reason.trim() : '';
  if (meta?.reasonExplicit && configuredReason) {
    return (interpolate(configuredReason) || DEFAULT_PDF_SIGNING_REASON).slice(0, 240);
  }
  if (cleanTenant) {
    return `${DEFAULT_PDF_SIGNING_REASON} for ${cleanTenant}`.slice(0, 240);
  }
  return (configuredReason || DEFAULT_PDF_SIGNING_REASON).slice(0, 240);
}

/**
 * Certify a flattened PDF with an invisible PAdES certifying signature
 * (`ES_CERTIFYING_SIGNATURE`, `/SubFilter /ETSI.CAdES.detached`, DocMDP P=1).
 *
 * When signing is unconfigured and optional, returns the original PDF bytes unchanged.
 * Throws HTTP 503 if signing is required or misconfigured.
 */
export async function certifyPdf(
  pdfBytes,
  {
    signer = null,
    reason,
    tenantName = null,
    location,
    contactInfo,
    name,
    signingDate = new Date(),
    ltvData = null,
    fetchImpl = fetch,
    logger = console,
  } = {},
) {
  if (!signer || !signer.isEnabled()) {
    if (signer?.isRequired?.() || signer?.invalid) {
      throw Object.assign(
        new Error(signer?.message || 'PDF certifying signature is required but signing credentials are unavailable'),
        { status: 503, code: 'pdf_signing_unavailable', expose: true },
      );
    }
    return Buffer.from(pdfBytes);
  }

  const meta = signer.getMetadata();
  const effectiveName = String(name || meta.signerName || 'Ready 4 Forms').slice(0, 120);
  const effectiveReason = resolvePdfSigningReason({ reason, meta, tenantName });
  const effectiveLocation = String(location || meta.location || '').slice(0, 120);
  const effectiveContact = String(contactInfo || meta.contactInfo || '').slice(0, 120);
  const effectiveDate = signingDate instanceof Date ? signingDate : new Date(signingDate);

  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const pages = doc.getPages();
  if (!pages.length) {
    throw new Error('Cannot certify an empty PDF (0 pages)');
  }
  const page0 = pages[0];

  const transformParams = doc.context.obj({
    Type: 'TransformParams',
    P: 1,
    V: PDFName.of('1.2'),
  });
  const sigRef = doc.context.obj({
    Type: 'SigRef',
    TransformMethod: 'DocMDP',
    TransformParams: transformParams,
    Data: doc.context.trailerInfo.Root,
  });

  const sigDict = doc.context.obj({
    Type: 'Sig',
    Filter: 'Adobe.PPKLite',
    SubFilter: 'ETSI.CAdES.detached',
    ByteRange: [0, BR_P1, BR_P2, BR_P3],
    Contents: PDFHexString.of('0'.repeat(PLACEHOLDER_HEX_LEN)),
    Reference: [sigRef],
    Name: PDFString.of(effectiveName),
    Reason: PDFString.of(effectiveReason),
    M: PDFString.of(formatPdfDate(effectiveDate)),
    ...(effectiveLocation ? { Location: PDFString.of(effectiveLocation) } : {}),
    ...(effectiveContact ? { ContactInfo: PDFString.of(effectiveContact) } : {}),
  });
  const sigDictRef = doc.context.register(sigDict);

  // Invisible certifying signature widget (Rect [0 0 0 0], F=132 = Print(4) | Locked(128))
  const widgetDict = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    T: PDFString.of('ES_CERTIFYING_SIGNATURE'),
    Rect: [0, 0, 0, 0],
    F: 132,
    P: page0.ref,
    V: sigDictRef,
  });
  const widgetRef = doc.context.register(widgetDict);

  const existingAnnots = page0.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
  if (existingAnnots) {
    existingAnnots.push(widgetRef);
  } else {
    page0.node.set(PDFName.of('Annots'), doc.context.obj([widgetRef]));
  }

  const existingAcroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (existingAcroForm) {
    const fields = existingAcroForm.lookupMaybe(PDFName.of('Fields'), PDFArray);
    if (fields) {
      fields.push(widgetRef);
    } else {
      existingAcroForm.set(PDFName.of('Fields'), doc.context.obj([widgetRef]));
    }
    existingAcroForm.set(PDFName.of('SigFlags'), PDFNumber.of(3));
  } else {
    doc.catalog.set(
      PDFName.of('AcroForm'),
      doc.context.obj({
        Fields: [widgetRef],
        SigFlags: 3,
      }),
    );
  }

  const existingPerms = doc.catalog.lookupMaybe(PDFName.of('Perms'), PDFDict);
  if (existingPerms) {
    existingPerms.set(PDFName.of('DocMDP'), sigDictRef);
  } else {
    doc.catalog.set(
      PDFName.of('Perms'),
      doc.context.obj({
        DocMDP: sigDictRef,
      }),
    );
  }

  const prepared = Buffer.from(await doc.save({ useObjectStreams: false }));
  const latin1 = prepared.toString('latin1');

  const brPlaceholder = `[ 0 ${BR_P1} ${BR_P2} ${BR_P3} ]`;
  const brIndex = prepared.indexOf(brPlaceholder);
  if (brIndex < 0) {
    throw new Error('Could not locate PDF /ByteRange placeholder');
  }

  const contentsMarker = `<${'0'.repeat(PLACEHOLDER_HEX_LEN)}>`;
  const contentsStart = latin1.indexOf(contentsMarker, brIndex);
  if (contentsStart < 0) {
    throw new Error('Could not locate PDF /Contents placeholder');
  }
  const contentsEnd = contentsStart + contentsMarker.length;

  const byteRange = [0, contentsStart, contentsEnd, prepared.length - contentsEnd];
  const actualBrInner = ` 0 ${byteRange[1]} ${byteRange[2]} ${byteRange[3]}`;
  if (actualBrInner.length + 3 > brPlaceholder.length) {
    throw new Error('Signed PDF is too large for fixed ByteRange placeholder');
  }
  const paddedBr = `[${actualBrInner}${' '.repeat(brPlaceholder.length - 2 - actualBrInner.length)} ]`;
  prepared.write(paddedBr, brIndex, 'latin1');

  const signedBytes = Buffer.concat([prepared.subarray(0, contentsStart), prepared.subarray(contentsEnd)]);
  const { cmsDer, tsaTokenDer, certChainDer } = await buildCadesSignature({
    signedBytes,
    signer,
    tsaUrl: meta.tsaUrl || '',
    tsaTimeoutMs: meta.tsaTimeoutMs || 5000,
    fetchImpl,
    logger,
  });

  const hexSig = cmsDer.toString('hex').toUpperCase();
  if (hexSig.length > PLACEHOLDER_HEX_LEN) {
    throw new Error(`CMS signature (${hexSig.length / 2} bytes) exceeds placeholder capacity (${PLACEHOLDER_HEX_LEN / 2} bytes)`);
  }
  prepared.write(hexSig + '0'.repeat(PLACEHOLDER_HEX_LEN - hexSig.length), contentsStart + 1, 'latin1');

  let finalPdf = prepared;
  const effectiveLtv =
    ltvData !== null
      ? ltvData
      : meta.ltvEnabled
        ? await collectLtvData({
            certChainDer,
            tsaTokenDer,
            timeoutMs: meta.ltvTimeoutMs || 5000,
            fetchImpl,
            logger,
          })
        : null;

  if (effectiveLtv && ((effectiveLtv.ocsps && effectiveLtv.ocsps.length > 0) || (effectiveLtv.crls && effectiveLtv.crls.length > 0))) {
    finalPdf = appendDssIncrementalUpdate(prepared, {
      certs: [...certChainDer, ...(effectiveLtv.certs || [])],
      ocsps: effectiveLtv.ocsps || [],
      crls: effectiveLtv.crls || [],
    });
  }

  return finalPdf;
}

/**
 * Validate whether bytes after the signed ByteRange consist exclusively of a single
 * well-formed `/Type /DSS` LTV incremental update (no new pages, widgets, or scripts).
 */
function isValidDssOnlyTail(tailBuf) {
  const tail = tailBuf.toString('latin1');
  if (!/\/Type\s*\/DSS\b/.test(tail)) return false;
  if (!/\bxref\b/.test(tail) || !/\btrailer\b/.test(tail) || !/\/Prev\s+\d+/.test(tail)) return false;
  if (!/%%EOF[\r\n]*$/.test(tail)) return false;

  // Inspect non-stream object headers/dicts in the incremental tail: only streams, one /DSS dict, and one Catalog+DSS allowed.
  const withoutStreams = tail.replace(/stream[\r\n][\s\S]*?endstream/g, '');
  if (/\/(JS|JavaScript|OpenAction|Launch|AA|URI|EmbeddedFile|Contents|Annot|Widget)\b/.test(withoutStreams)) {
    return false;
  }
  if (/\/Type\s*\/Page\b/.test(withoutStreams)) {
    return false;
  }
  const objMatches = [...withoutStreams.matchAll(/(\d+)\s+\d+\s+obj\b([\s\S]*?)endobj/g)];
  if (objMatches.length < 2) return false;
  let dssCount = 0;
  let catalogCount = 0;
  for (const [, , body] of objMatches) {
    if (/\/Type\s*\/DSS\b/.test(body)) {
      dssCount++;
    } else if (/\/Type\s*\/Catalog\b/.test(body) && /\/DSS\s+\d+\s+\d+\s+R\b/.test(body)) {
      catalogCount++;
    } else if (/^\s*<<\s*\/Length\s+\d+\s*>>\s*$/.test(body)) {
      // Cert / OCSP / CRL binary stream
    } else {
      return false;
    }
  }
  return dssCount === 1 && catalogCount === 1;
}

/**
 * Inspect and cryptographically verify a PDF's embedded PAdES certifying signature.
 * Handles both uncertified (legacy) PDFs and PAdES-certified PDFs cleanly.
 */
export function inspectPdfCertification(pdfBytes) {
  const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes || '');
  if (!buf.length) {
    return { certified: false, status: 'uncertified', valid: null };
  }
  const latin1 = buf.toString('latin1');
  const subFilterMatch = /\/SubFilter\s*\/(ETSI\.CAdES\.detached|adbe\.pkcs7\.detached)\b/.exec(latin1);
  if (!subFilterMatch) {
    return { certified: false, status: 'uncertified', valid: null };
  }

  // Locate enclosing signature dictionary around SubFilter
  const dictOpen = latin1.lastIndexOf('<<', subFilterMatch.index);
  const dictClose = dictOpen >= 0 ? findMatchingDictEnd(latin1, dictOpen) : -1;
  const sigRegion = dictOpen >= 0 && dictClose >= 0 ? latin1.slice(dictOpen, dictClose + 2) : latin1;

  const brMatch = /\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(sigRegion);
  if (!brMatch) {
    return {
      certified: true,
      status: 'invalid',
      valid: false,
      subFilter: subFilterMatch[1],
      error: 'Missing /ByteRange in signature dictionary',
    };
  }

  const [a, b, c, d] = [Number(brMatch[1]), Number(brMatch[2]), Number(brMatch[3]), Number(brMatch[4])];
  const pMatch = /\/TransformMethod\s*\/DocMDP[\s\S]*?\/P\s+(\d+)/.exec(sigRegion);
  const docMdpPermission = pMatch ? Number(pMatch[1]) : null;
  const signerName = extractPdfDictLiteral(sigRegion, 'Name');
  const reason = extractPdfDictLiteral(sigRegion, 'Reason');
  const signingDate = extractPdfDictLiteral(sigRegion, 'M');
  const fieldNameMatch =
    /\/FT\s*\/Sig[\s\S]{0,400}?\/T\s*\(([^)]*)\)/.exec(latin1) ||
    /\/T\s*\(([^)]*)\)[\s\S]{0,400}?\/FT\s*\/Sig/.exec(latin1) ||
    /\/T\s*\(([^)]*)\)/.exec(latin1);

  const metaFields = {
    subFilter: subFilterMatch[1],
    docMdpPermission,
    fieldName: fieldNameMatch ? unescapePdfLiteral(fieldNameMatch[1]) : null,
    signerName,
    reason,
    signingDate,
  };

  if (a !== 0 || b <= 0 || c <= b || d <= 0 || c + d > buf.length) {
    return {
      certified: true,
      status: 'invalid',
      valid: false,
      coversWholeDocument: false,
      hasLtvDss: false,
      ...metaFields,
      error: 'Invalid PDF /ByteRange bounds',
    };
  }

  if (buf[b] !== 0x3c || buf[c - 1] !== 0x3e) {
    return {
      certified: true,
      status: 'invalid',
      valid: false,
      coversWholeDocument: false,
      hasLtvDss: false,
      ...metaFields,
      error: 'PDF /ByteRange gap does not align cleanly with /Contents hex bounds',
    };
  }

  const tailBuf = buf.subarray(c + d);
  let coversWholeDocument = tailBuf.length === 0;
  let hasLtvDss = false;
  if (!coversWholeDocument) {
    hasLtvDss = isValidDssOnlyTail(tailBuf);
    coversWholeDocument = hasLtvDss;
  }

  const hexText = buf.subarray(b + 1, c - 1).toString('latin1').replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]+$/.test(hexText) || hexText.length % 2 !== 0) {
    return {
      certified: true,
      status: 'invalid',
      valid: false,
      coversWholeDocument,
      hasLtvDss,
      ...metaFields,
      error: 'Malformed hex string in /Contents',
    };
  }

  let cmsDer;
  try {
    const rawPadded = Buffer.from(hexText, 'hex');
    cmsDer = Buffer.from(parseDer(rawPadded, 0).raw);
  } catch (err) {
    return {
      certified: true,
      status: 'invalid',
      valid: false,
      coversWholeDocument,
      hasLtvDss,
      ...metaFields,
      error: `Invalid CMS ASN.1 DER in /Contents: ${err.message}`,
    };
  }

  const signedBytes = Buffer.concat([buf.subarray(0, b), buf.subarray(c, c + d)]);
  const cmsResult = verifyCmsSignature(cmsDer, signedBytes);
  const valid = Boolean(coversWholeDocument && cmsResult.valid);

  return {
    ...metaFields,
    ...cmsResult,
    certified: true,
    status: valid ? 'valid' : 'invalid',
    valid,
    coversWholeDocument,
    hasLtvDss,
    error: !coversWholeDocument
      ? 'Document has unauthorized incremental bytes after the certified ByteRange'
      : cmsResult.error,
  };
}
