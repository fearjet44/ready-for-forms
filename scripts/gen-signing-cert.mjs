import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

function parseArgs(argv) {
  const opts = {
    outDir: './secret/pdf-signing',
    cn: 'Ready 4 Forms Document Signing',
    caCn: 'Ready 4 Forms Private Root CA',
    org: 'Ready 4 Forms',
    days: 1825,
    caDays: 3650,
    alg: 'rsa',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i];
    else if (a === '--cn' && argv[i + 1]) opts.cn = argv[++i];
    else if (a === '--ca-cn' && argv[i + 1]) opts.caCn = argv[++i];
    else if (a === '--org' && argv[i + 1]) opts.org = argv[++i];
    else if (a === '--days' && argv[i + 1]) opts.days = Number(argv[++i]) || opts.days;
    else if (a === '--alg' && argv[i + 1]) opts.alg = String(argv[++i]).toLowerCase();
    else if (!a.startsWith('-')) opts.outDir = a;
  }
  if (opts.alg !== 'rsa' && opts.alg !== 'ecdsa') {
    throw new Error(`Unsupported --alg "${opts.alg}" (expected rsa or ecdsa)`);
  }
  return opts;
}

function runOpenssl(args) {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

function sanitizeDnValue(val) {
  return String(val || '').replace(/[\/\\=+<>#;,"\r\n]+/g, ' ').trim() || 'Ready 4 Forms';
}

const opts = parseArgs(process.argv.slice(2));
const outDir = path.resolve(opts.outDir);
mkdirSync(outDir, { recursive: true, mode: 0o700 });

const caKey = path.join(outDir, 'ca.key.pem');
const caCert = path.join(outDir, 'ca.cert.pem');
const caExt = path.join(outDir, '.ca.ext.tmp');
const caSrl = path.join(outDir, 'ca.cert.srl');

const leafKey = path.join(outDir, 'signing.key.pem');
const leafCsr = path.join(outDir, '.signing.csr.tmp');
const leafCert = path.join(outDir, 'signing.cert.pem');
const leafExt = path.join(outDir, '.signing.ext.tmp');
const chainPem = path.join(outDir, 'signing.chain.pem');

try {
  // 1. Private Root CA
  runOpenssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', caKey]);
  chmodSync(caKey, 0o600);
  writeFileSync(
    caExt,
    [
      '[req]',
      'distinguished_name = req_dn',
      'x509_extensions = v3_ca',
      'prompt = no',
      '[req_dn]',
      `O = ${sanitizeDnValue(opts.org)}`,
      `CN = ${sanitizeDnValue(opts.caCn)}`,
      '[v3_ca]',
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid:always,issuer',
      'basicConstraints=critical,CA:TRUE',
      'keyUsage=critical,keyCertSign,cRLSign',
    ].join('\n'),
  );
  runOpenssl([
    'req',
    '-x509',
    '-new',
    '-key',
    caKey,
    '-sha256',
    '-days',
    String(opts.caDays),
    '-config',
    caExt,
    '-out',
    caCert,
  ]);

  // 2. Document Signing Leaf Key & Certificate
  if (opts.alg === 'ecdsa') {
    runOpenssl(['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', leafKey]);
  } else {
    runOpenssl(['genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', leafKey]);
  }
  chmodSync(leafKey, 0o600);

  runOpenssl([
    'req',
    '-new',
    '-key',
    leafKey,
    '-subj',
    `/O=${sanitizeDnValue(opts.org)}/CN=${sanitizeDnValue(opts.cn)}`,
    '-out',
    leafCsr,
  ]);

  writeFileSync(
    leafExt,
    [
      '[v3_signing]',
      'basicConstraints=critical,CA:FALSE',
      'keyUsage=critical,digitalSignature,nonRepudiation',
      'extendedKeyUsage=emailProtection,1.2.840.113583.1.1.5',
      'subjectKeyIdentifier=hash',
      'authorityKeyIdentifier=keyid,issuer',
    ].join('\n'),
  );

  runOpenssl([
    'x509',
    '-req',
    '-in',
    leafCsr,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    leafCert,
    '-days',
    String(opts.days),
    '-sha256',
    '-extfile',
    leafExt,
    '-extensions',
    'v3_signing',
  ]);

  const leafPemText = readFileSync(leafCert, 'utf8').trim();
  const caPemText = readFileSync(caCert, 'utf8').trim();
  writeFileSync(chainPem, `${leafPemText}\n${caPemText}\n`);
} finally {
  rmSync(caExt, { force: true });
  rmSync(leafCsr, { force: true });
  rmSync(leafExt, { force: true });
  rmSync(caSrl, { force: true });
}

const oneLine = (filePath) => readFileSync(filePath, 'utf8').trim().replace(/\r?\n/g, '\\n');

console.log(`Generated Private CA + PDF Document Signing credentials in ${outDir}`);
console.log(`- CA Cert:      ${caCert}`);
console.log(`- Signing Cert: ${leafCert}`);
console.log(`- Signing Chain:${chainPem}`);
console.log(`- Signing Key:  ${leafKey}`);
console.log('');
console.log('Local / file-path configuration:');
console.log(`PDF_SIGNING_CERT_PATH=${chainPem}`);
console.log(`PDF_SIGNING_KEY_PATH=${leafKey}`);
console.log('');
console.log('Single-line secret configuration (e.g. `fly secrets set`):');
console.log(`PDF_SIGNING_CERT_PEM="${oneLine(chainPem)}"`);
console.log(`PDF_SIGNING_KEY_PEM="${oneLine(leafKey)}"`);
