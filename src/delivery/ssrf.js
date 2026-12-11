import dns from 'node:dns/promises';
import net from 'node:net';

function parseIpv4Int(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isPrivateIpv4Int(n) {
  const first = (n >>> 24) & 0xff;
  const second = (n >>> 16) & 0xff;
  if (first === 0) return true; // 0.0.0.0/8 ("this network")
  if (first === 10) return true; // 10.0.0.0/8 RFC1918
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 RFC1918
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 RFC1918
  if (first === 192 && second === 0 && ((n >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24
  if (first === 192 && second === 0 && ((n >>> 8) & 0xff) === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (first === 198 && (second === 18 || second === 19)) return true; // 198.18.0.0/15 benchmarking
  if (first >= 224) return true; // multicast & reserved
  return false;
}

function normalizeIpv6(raw) {
  let addr = String(raw || '').trim().toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) addr = addr.slice(0, zone);
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  return addr;
}

/**
 * Returns true if an IPv4 or IPv6 literal is loopback, link-local, RFC1918 private,
 * CGNAT, cloud-metadata, multicast, or otherwise non-routable on the public Internet.
 */
export function isPrivateIp(rawIp) {
  const clean = normalizeIpv6(rawIp);
  if (!clean) return true;

  const v4 = net.isIPv4(clean);
  if (v4) {
    const num = parseIpv4Int(clean);
    return num === null ? true : isPrivateIpv4Int(num);
  }

  if (!net.isIPv6(clean)) return true;
  if (clean === '::' || clean === '::1') return true;

  // Handle ::ffff:a.b.c.d (IPv4-mapped IPv6)
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(clean);
  if (mappedDotted) {
    const num = parseIpv4Int(mappedDotted[1]);
    return num === null ? true : isPrivateIpv4Int(num);
  }

  // Handle ::ffff:xxxx:xxxx (IPv4-mapped IPv6 hex form)
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(clean);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const num = ((hi << 16) | lo) >>> 0;
    return isPrivateIpv4Int(num);
  }

  // Inspect first 16-bit hextet for ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  const firstPart = clean.split(':')[0];
  const firstWord = firstPart ? parseInt(firstPart, 16) : 0;
  if (Number.isNaN(firstWord)) return true;
  if ((firstWord & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((firstWord & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstWord & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

const LOCAL_HOSTNAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i;

/**
 * Validate webhook URL syntax and policy without performing network DNS calls.
 * Unless `allowPrivateUrls` is true, requires HTTPS and blocks local/private hosts.
 */
export function validateWebhookUrl(rawUrl, { allowPrivateUrls = false } = {}) {
  const s = String(rawUrl ?? '').trim();
  if (!s) throw Object.assign(new Error('Webhook URL is required'), { status: 400, expose: true });
  if (s.length > 2048) throw Object.assign(new Error('Webhook URL is too long'), { status: 400, expose: true });

  let u;
  try {
    u = new URL(s);
  } catch {
    throw Object.assign(new Error('Webhook URL must be a valid URL'), { status: 400, expose: true });
  }

  if (u.username || u.password) {
    throw Object.assign(new Error('Webhook URL must not contain embedded credentials'), { status: 400, expose: true });
  }

  if (allowPrivateUrls) {
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      throw Object.assign(new Error('Webhook URL must use http:// or https://'), { status: 400, expose: true });
    }
    return u.toString();
  }

  if (u.protocol !== 'https:') {
    throw Object.assign(new Error('Webhook URL must use https:// (set WEBHOOK_ALLOW_PRIVATE_URLS=1 for local HTTP dev)'), {
      status: 400,
      expose: true,
    });
  }

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || LOCAL_HOSTNAMES.test(host)) {
    throw Object.assign(new Error('Webhook URL cannot target localhost or internal hostnames'), {
      status: 400,
      expose: true,
    });
  }

  if (net.isIP(host) && isPrivateIp(host)) {
    throw Object.assign(new Error('Webhook URL cannot target a private, loopback, or link-local IP address'), {
      status: 400,
      expose: true,
    });
  }

  return u.toString();
}

/**
 * Full runtime SSRF guard called right before dispatching a webhook HTTP POST:
 * validates syntax + resolves DNS records and rejects private/loopback/metadata IPs
 * unless `allowPrivateUrls` is explicitly enabled.
 */
export async function assertWebhookUrlSafe(rawUrl, { allowPrivateUrls = false, lookup = dns.lookup } = {}) {
  const cleanUrl = validateWebhookUrl(rawUrl, { allowPrivateUrls });
  if (allowPrivateUrls) return cleanUrl;

  const u = new URL(cleanUrl);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw Object.assign(new Error('Blocked webhook target IP (private or loopback)'), { retryable: false });
    }
    return cleanUrl;
  }

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error(`Could not resolve webhook host "${host}"`), { retryable: true });
  }
  const addrs = Array.isArray(records) ? records : records ? [records] : [];
  if (!addrs.length) {
    throw Object.assign(new Error(`Webhook host "${host}" resolved to no addresses`), { retryable: true });
  }
  for (const r of addrs) {
    const ip = typeof r === 'string' ? r : r?.address;
    if (!ip || isPrivateIp(ip)) {
      throw Object.assign(new Error('Blocked webhook target resolving to a private, loopback, or metadata IP'), {
        retryable: false,
      });
    }
  }
  return cleanUrl;
}
