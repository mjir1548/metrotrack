// server/certificats.js : certificats X.509 écrits en JS pur (étape U8).
// Relus par node:crypto, utilisés par un vrai serveur node:https ; contrôles croisés avec le CLI
// openssl s'il est présent (sinon ces tests-là sont sautés).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { createServer, request } from 'node:https';
import { generateCa, generateServerCertificate, generateCertificates, SERVER_DAYS } from '../server/certificats.js';

const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const DAY_MS = 24 * 60 * 60 * 1000;
let dir, certs;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-certificats-'));
  certs = generateCertificates();
  writeFileSync(join(dir, 'ca.crt'), certs.ca.cert);
  writeFileSync(join(dir, 'ca.key'), certs.ca.key);
  writeFileSync(join(dir, 'server.crt'), certs.server.cert);
  writeFileSync(join(dir, 'server.key'), certs.server.key);
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('CA : auto-signée, CA:TRUE, EC P-256, clé PKCS#8 correspondante', () => {
  const ca = new X509Certificate(certs.ca.cert);
  assert.equal(ca.ca, true);
  assert.equal(ca.subject, 'CN=MetroTrack CA locale');
  assert.equal(ca.issuer, ca.subject);
  assert.ok(ca.verify(ca.publicKey), 'auto-signée');
  assert.match(certs.ca.key, /^-----BEGIN PRIVATE KEY-----\n/); // PKCS#8
  const key = createPrivateKey(certs.ca.key);
  assert.equal(key.asymmetricKeyType, 'ec');
  assert.equal(key.asymmetricKeyDetails.namedCurve, 'prime256v1');
  assert.ok(ca.checkPrivateKey(key));
});

test('certificat serveur : signé par la CA, SAN localhost/127.0.0.1/::1, serverAuth, ~825 jours', () => {
  const ca = new X509Certificate(certs.ca.cert);
  const srv = new X509Certificate(certs.server.cert);
  assert.equal(srv.ca, false);
  assert.equal(srv.subject, 'CN=localhost');
  assert.equal(srv.issuer, ca.subject);
  assert.ok(srv.verify(ca.publicKey), 'signé par la CA');
  assert.ok(srv.checkIssued(ca));
  assert.equal(srv.verify(srv.publicKey), false);
  assert.equal(srv.subjectAltName, 'DNS:localhost, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1');
  assert.deepEqual(srv.keyUsage, ['1.3.6.1.5.5.7.3.1']); // extendedKeyUsage = serverAuth
  assert.equal(srv.checkHost('localhost'), 'localhost');
  assert.equal(srv.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(srv.checkIP('::1'), '::1');
  assert.equal(srv.checkHost('evil.example'), undefined);
  assert.equal(srv.checkIP('10.0.0.1'), undefined);
  assert.ok(srv.checkPrivateKey(createPrivateKey(certs.server.key)));
  const days = (Date.parse(srv.validTo) - Date.parse(srv.validFrom)) / DAY_MS;
  assert.ok(Math.abs(days - SERVER_DAYS) < 1, `validité ${days} j`);
  assert.ok(Date.parse(srv.validFrom) <= Date.now(), 'déjà valide');
  // Numéros de série aléatoires, positifs.
  assert.notEqual(srv.serialNumber, ca.serialNumber);
  assert.match(srv.serialNumber, /^[0-7][0-9A-F]{31}$/i);
});

test('dates après 2049 : GeneralizedTime (RFC 5280), relue correctement', () => {
  const now = new Date('2045-06-01T12:00:00Z');
  const ca = generateCa({ now, days: 3650 });
  const cert = new X509Certificate(ca.cert);
  assert.equal(new Date(cert.validTo).getUTCFullYear(), 2055);
  assert.equal(new Date(cert.validFrom).getUTCFullYear(), 2045);
});

test('clé de CA qui ne correspond pas à son certificat : refusée', () => {
  const other = generateCa();
  assert.throws(() => generateServerCertificate({ cert: certs.ca.cert, key: other.key }), /ne correspond pas/);
});

test('HTTPS : un serveur node:https démarre avec ces certificats ; client avec la CA : accepté ; autre CA : refusé', async () => {
  const server = createServer({ cert: certs.server.cert, key: certs.server.key }, (req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  // host : adresse jointe ; servername : nom vérifié dans le certificat (SNI).
  const get = (ca, host = 'localhost', servername = undefined) => new Promise((resolve, reject) => {
    const req = request({ host, port, path: '/', ca, agent: false, ...(servername && { servername }) }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    assert.equal(await get(certs.ca.cert), 'ok');
    assert.equal(await get(certs.ca.cert, '127.0.0.1'), 'ok');
    await assert.rejects(get(generateCa().cert), /self-signed|unable to (get|verify)/i);
    // Nom absent du certificat : refusé par la vérification du nom.
    await assert.rejects(get(certs.ca.cert, '127.0.0.1', 'evil.example'), /altnames|does not match/i);
  } finally {
    server.close();
  }
});

test('openssl : chaîne valide en mode strict, contrainte de noms critique (localhost, 127.0.0.1, ::1)', { skip: !hasOpenssl && 'openssl absent' }, () => {
  const out = execFileSync('openssl', ['verify', '-x509_strict', '-purpose', 'sslserver', '-CAfile', 'ca.crt', 'server.crt'], { cwd: dir, encoding: 'utf8' });
  assert.match(out, /server\.crt: OK/);
  const caText = execFileSync('openssl', ['x509', '-in', 'ca.crt', '-noout', '-ext', 'nameConstraints,basicConstraints,keyUsage'], { cwd: dir, encoding: 'utf8' });
  assert.match(caText, /Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
  assert.match(caText, /Key Usage: critical\s+Certificate Sign, CRL Sign/);
  assert.match(caText, /Name Constraints: critical/);
  assert.match(caText, /Permitted:\s+DNS:localhost\s+IP:127\.0\.0\.1\/255\.255\.255\.255\s+IP:0:0:0:0:0:0:0:1\/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF\s*/);
  assert.doesNotMatch(caText, /Excluded/);
  const srvText = execFileSync('openssl', ['x509', '-in', 'server.crt', '-noout', '-ext', 'basicConstraints,keyUsage,authorityKeyIdentifier'], { cwd: dir, encoding: 'utf8' });
  assert.match(srvText, /Basic Constraints: critical\s+CA:FALSE/);
  assert.match(srvText, /Key Usage: critical\s+Digital Signature/);
  const caSki = execFileSync('openssl', ['x509', '-in', 'ca.crt', '-noout', '-ext', 'subjectKeyIdentifier'], { cwd: dir, encoding: 'utf8' }).split('\n')[1].trim();
  assert.ok(srvText.includes(caSki), 'authorityKeyIdentifier = identifiant de clé de la CA');
});

test('contrainte de noms appliquée : un certificat signé par la CA pour un autre nom est rejeté (openssl et node)', { skip: !hasOpenssl && 'openssl absent' }, async () => {
  // Si la clé de la CA fuyait : un certificat « evil.example » signé par elle reste refusé.
  const ossl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'evil.cnf'), '[evil]\nbasicConstraints = critical,CA:FALSE\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:evil.example\n');
  ossl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', 'evil.key');
  ossl('req', '-new', '-key', 'evil.key', '-subj', '/CN=evil.example', '-out', 'evil.csr');
  ossl('x509', '-req', '-in', 'evil.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', '7',
    '-days', '1', '-sha256', '-extfile', 'evil.cnf', '-extensions', 'evil', '-out', 'evil.crt');
  const verify = spawnSync('openssl', ['verify', '-CAfile', 'ca.crt', 'evil.crt'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(verify.status, 0);
  assert.match(verify.stdout + verify.stderr, /permitted subtree violation/);

  const server = createServer({ cert: readFileSync(join(dir, 'evil.crt')), key: readFileSync(join(dir, 'evil.key')) }, (req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const attempt = new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', servername: 'evil.example', port: server.address().port, ca: certs.ca.cert, checkServerIdentity: () => undefined }, resolve);
      req.on('error', reject);
      req.end();
    });
    await assert.rejects(attempt, /permitted subtree violation|subtree/i);
  } finally {
    server.close();
  }
});
