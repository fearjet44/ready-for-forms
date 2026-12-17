/**
 * Minimal pure-JS ASN.1 DER encoder and parser for PAdES / CAdES CMS,
 * X.509 certificates, RFC 3161 timestamps, and RFC 6960 OCSP requests/responses.
 */

export function derLen(length) {
  if (!Number.isInteger(length) || length < 0) {
    throw new Error(`Invalid DER length: ${length}`);
  }
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function derTag(tag, ...parts) {
  const body = parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts.map((p) => Buffer.from(p)));
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

export function derSeq(...items) {
  return derTag(0x30, ...items);
}

/**
 * SET OF / SET in DER: elements MUST be sorted lexicographically by their
 * complete DER encoding (X.690 §11.6).
 */
export function derSet(...items) {
  const sorted = items.map((x) => Buffer.from(x)).sort(Buffer.compare);
  return derTag(0x31, ...sorted);
}

export function derInt(value) {
  if (typeof value === 'bigint' || typeof value === 'number') {
    let n = BigInt(value);
    if (n === 0n) return Buffer.from([0x02, 0x01, 0x00]);
    if (n > 0n) {
      const out = [];
      while (n > 0n) {
        out.unshift(Number(n & 0xffn));
        n >>= 8n;
      }
      if (out[0] & 0x80) out.unshift(0x00);
      return derTag(0x02, Buffer.from(out));
    }
    // Negative two's complement
    const out = [];
    let cur = n;
    while (cur < -1n || out.length === 0 || !(out[0] & 0x80)) {
      out.unshift(Number(cur & 0xffn));
      cur >>= 8n;
      if (cur === -1n && (out[0] & 0x80)) break;
    }
    return derTag(0x02, Buffer.from(out));
  }
  let buf = Buffer.from(value);
  if (buf.length === 0) return Buffer.from([0x02, 0x01, 0x00]);
  // Preserve caller's already-signed big-endian positive/unsigned magnitude safely:
  while (buf.length > 1 && buf[0] === 0x00 && (buf[1] & 0x80) === 0) {
    buf = buf.subarray(1);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

export function derOctetString(buf) {
  return derTag(0x04, Buffer.from(buf));
}

export function derNull() {
  return Buffer.from([0x05, 0x00]);
}

export function derBoolean(flag) {
  return Buffer.from([0x01, 0x01, flag ? 0xff : 0x00]);
}

export function derBitString(buf, unusedBits = 0) {
  return derTag(0x03, Buffer.from([unusedBits]), Buffer.from(buf));
}

export function derUtf8(text) {
  return derTag(0x0c, Buffer.from(String(text ?? ''), 'utf8'));
}

export function derOid(oid) {
  const parts = String(oid)
    .trim()
    .split('.')
    .map((s) => Number(s));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const [c0, c1, ...rest] = parts;
  if (c0 > 2 || (c0 < 2 && c1 >= 40)) {
    throw new Error(`Invalid OID root arcs: ${oid}`);
  }
  const out = [c0 * 40 + c1];
  for (const arc of rest) {
    if (arc === 0) {
      out.push(0);
      continue;
    }
    const vlq = [];
    let v = arc;
    while (v > 0) {
      vlq.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    }
    for (let i = 0; i < vlq.length - 1; i++) vlq[i] |= 0x80;
    out.push(...vlq);
  }
  return derTag(0x06, Buffer.from(out));
}

export function decodeOid(buf) {
  const b = Buffer.from(buf);
  if (b.length === 0) throw new Error('Empty OID');
  const first = b[0];
  const c0 = first < 40 ? 0 : first < 80 ? 1 : 2;
  const c1 = first - c0 * 40;
  const arcs = [c0, c1];
  let i = 1;
  while (i < b.length) {
    let val = 0;
    while (i < b.length) {
      const byte = b[i++];
      val = val * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) break;
    }
    arcs.push(val);
  }
  return arcs.join('.');
}

export function derExplicit(tagNum, ...parts) {
  if (tagNum < 0 || tagNum > 30) throw new Error(`Unsupported explicit context tag: ${tagNum}`);
  return derTag(0xa0 | tagNum, ...parts);
}

export function derImplicit(tagNum, constructed, ...parts) {
  if (tagNum < 0 || tagNum > 30) throw new Error(`Unsupported implicit context tag: ${tagNum}`);
  return derTag((constructed ? 0xa0 : 0x80) | tagNum, ...parts);
}

/**
 * Parse one ASN.1 DER (or BER definite/indefinite) TLV element starting at `offset`.
 */
export function parseDer(buf, offset = 0) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (offset < 0 || offset >= b.length) {
    throw new Error(`DER offset out of range: ${offset}`);
  }
  const tagByte = b[offset];
  const tagClass = (tagByte & 0xc0) >> 6;
  const constructed = Boolean(tagByte & 0x20);
  let tagNumber = tagByte & 0x1f;
  let cursor = offset + 1;
  if (tagNumber === 0x1f) {
    tagNumber = 0;
    while (cursor < b.length) {
      const next = b[cursor++];
      tagNumber = (tagNumber << 7) | (next & 0x7f);
      if ((next & 0x80) === 0) break;
    }
  }
  if (cursor >= b.length) throw new Error('Truncated DER length');
  const lenByte = b[cursor++];
  let contentLen = 0;
  let indefinite = false;
  if (lenByte === 0x80) {
    if (!constructed) throw new Error('Indefinite length used on primitive TLV');
    indefinite = true;
  } else if ((lenByte & 0x80) === 0) {
    contentLen = lenByte;
  } else {
    const numOctets = lenByte & 0x7f;
    if (numOctets === 0 || numOctets > 6 || cursor + numOctets > b.length) {
      throw new Error('Invalid DER long length');
    }
    for (let i = 0; i < numOctets; i++) {
      contentLen = contentLen * 256 + b[cursor++];
    }
  }

  const contentStart = cursor;
  const headerLen = contentStart - offset;
  let children = null;
  let end;
  let contentEnd;

  if (indefinite) {
    children = [];
    let p = contentStart;
    while (true) {
      if (p + 1 >= b.length) throw new Error('Unterminated indefinite-length BER');
      if (b[p] === 0x00 && b[p + 1] === 0x00) {
        contentEnd = p;
        end = p + 2;
        break;
      }
      const child = parseDer(b, p);
      children.push(child);
      p = child.end;
    }
    contentLen = contentEnd - contentStart;
  } else {
    contentEnd = contentStart + contentLen;
    end = contentEnd;
    if (end > b.length) throw new Error(`Truncated DER value (need ${end}, have ${b.length})`);
    if (constructed) {
      children = [];
      let p = contentStart;
      while (p < contentEnd) {
        const child = parseDer(b, p);
        children.push(child);
        p = child.end;
      }
    }
  }

  return {
    tag: tagByte,
    tagClass,
    tagNumber,
    constructed,
    headerLen,
    contentStart,
    contentLen,
    contentEnd,
    end,
    raw: b.subarray(offset, end),
    content: b.subarray(contentStart, contentEnd),
    children,
  };
}

/**
 * Extract raw DER sub-structures needed for CAdES IssuerSerial & SigningCertificateV2
 * from an X.509 certificate DER buffer.
 */
export function extractCertFields(certDer) {
  const cert = parseDer(certDer);
  const tbs = cert.children?.[0];
  if (!tbs || tbs.tag !== 0x30 || !tbs.children?.length) {
    throw new Error('Invalid X.509 certificate structure');
  }
  let idx = 0;
  // Optional version [0] EXPLICIT
  if (tbs.children[idx]?.tag === 0xa0) idx++;
  const serialNode = tbs.children[idx++];
  const sigAlgNode = tbs.children[idx++];
  const issuerNode = tbs.children[idx++];
  const validityNode = tbs.children[idx++];
  const subjectNode = tbs.children[idx++];
  const spkiNode = tbs.children[idx++];
  if (!serialNode || !sigAlgNode || !issuerNode || !validityNode || !subjectNode || !spkiNode) {
    throw new Error('Incomplete X.509 TBSCertificate');
  }
  const spkiBitString = spkiNode.children?.[1]?.content?.subarray(1) || Buffer.alloc(0);
  const extWrapper = tbs.children.slice(idx).find((c) => c.tag === 0xa3) || null;
  const extensions = extWrapper?.children?.[0]?.children || [];
  return {
    tbsDer: tbs.raw,
    serialDer: serialNode.raw,
    serialContent: serialNode.content,
    issuerDer: issuerNode.raw,
    subjectDer: subjectNode.raw,
    spkiDer: spkiNode.raw,
    spkiBitString,
    extensions,
  };
}

function collectIa5UrlsFromGeneralNames(seqNode) {
  const urls = [];
  if (!seqNode?.children) return urls;
  for (const gn of seqNode.children) {
    // uniformResourceIdentifier [6] IMPLICIT IA5String -> tag 0x86
    if (gn.tag === 0x86) {
      const url = gn.content.toString('ascii').trim();
      if (/^https?:\/\//i.test(url)) urls.push(url);
    }
  }
  return urls;
}

/**
 * Extract HTTP(S) OCSP responder URLs (AIA) and CRL Distribution Point URLs from an X.509 cert.
 */
export function extractCertRevocationUrls(certDer) {
  const ocspUrls = [];
  const crlUrls = [];
  let fields;
  try {
    fields = extractCertFields(certDer);
  } catch {
    return { ocspUrls, crlUrls };
  }
  for (const ext of fields.extensions) {
    const oidNode = ext.children?.[0];
    if (!oidNode || oidNode.tag !== 0x06) continue;
    const oid = decodeOid(oidNode.content);
    // Optional critical BOOLEAN at index 1, OCTET STRING extnValue last
    const extnValNode = ext.children[ext.children.length - 1];
    if (!extnValNode || extnValNode.tag !== 0x04) continue;
    let inner;
    try {
      inner = parseDer(extnValNode.content);
    } catch {
      continue;
    }
    if (oid === '1.3.6.1.5.5.7.1.1' && inner.children) {
      // AuthorityInfoAccessSyntax ::= SEQUENCE OF AccessDescription
      for (const ad of inner.children) {
        const methodNode = ad.children?.[0];
        const locNode = ad.children?.[1];
        if (methodNode?.tag === 0x06 && decodeOid(methodNode.content) === '1.3.6.1.5.5.7.48.1') {
          if (locNode?.tag === 0x86) {
            const url = locNode.content.toString('ascii').trim();
            if (/^https?:\/\//i.test(url) && !ocspUrls.includes(url)) ocspUrls.push(url);
          }
        }
      }
    } else if (oid === '2.5.29.31' && inner.children) {
      // CRLDistributionPoints ::= SEQUENCE OF DistributionPoint
      for (const dp of inner.children) {
        const dpName = dp.children?.find((c) => c.tag === 0xa0);
        if (!dpName?.children) continue;
        // fullName [0] IMPLICIT GeneralNames -> tag 0xa0
        const fullName = dpName.children.find((c) => c.tag === 0xa0);
        if (!fullName) continue;
        for (const url of collectIa5UrlsFromGeneralNames(fullName)) {
          if (!crlUrls.includes(url)) crlUrls.push(url);
        }
      }
    }
  }
  return { ocspUrls, crlUrls };
}
