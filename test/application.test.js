// Mode « application » (étape U8) : server/application.js, « server/main.js app » et
// tools/lanceur-app.mjs, sur des dossiers de données temporaires et des ports libres
// (jamais %LOCALAPPDATA%, jamais 8443 ni la démo).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { request } from 'node:https';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  dataDirectory, prepareDataDir, ensureCertificates, choosePort, preferredPortsFromEnv,
  backupIfDue, listBackups, backupName, BACKUPS_KEPT,
} from '../server/application.js';
import { generateCa, generateServerCertificate } from '../server/certificats.js';
import { openDb } from '../server/db.js';

const ROOT = join(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
let base;
const children = [];

before(() => { base = mkdtempSync(join(tmpdir(), 'metrotrack-app-')); });
after(() => {
  for (const child of children) if (child.exitCode === null) child.kill();
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const freePort = () => new Promise((resolve) => {
  const s = createTcpServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const newDir = (name) => join(base, name);

test('dossier de données : METROTRACK_DATA, sinon %LOCALAPPDATA%\\MetroTrack', () => {
  assert.equal(dataDirectory({ METROTRACK_DATA: 'C:\\x\\données' }), 'C:\\x\\données');
  assert.equal(dataDirectory({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }), join('C:\\Users\\u\\AppData\\Local', 'MetroTrack'));
});

test('METROTRACK_PORT : un entier valide, sinon erreur ; absent : liste par défaut commençant par 8443', () => {
  assert.deepEqual(preferredPortsFromEnv({ METROTRACK_PORT: '28443' }), [28443]);
  assert.equal(preferredPortsFromEnv({})[0], 8443);
  for (const bad of ['0', '65536', 'abc', '80; x', '-1']) {
    assert.throws(() => preferredPortsFromEnv({ METROTRACK_PORT: bad }), /METROTRACK_PORT invalide/, bad);
  }
});

test('choix du port : le premier libre de la liste ; tous pris : un port libre attribué par le système', async () => {
  const busy = createTcpServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  const taken = busy.address().port;
  const free = await freePort();
  try {
    assert.equal(await choosePort([taken, free]), free);
    const other = await choosePort([taken]);
    assert.ok(Number.isInteger(other) && other > 0 && other !== taken);
  } finally {
    busy.close();
  }
});

test('premier lancement : config.json créée (127.0.0.1, port choisi, base, tls), certificats générés ; config existante jamais réécrite', async () => {
  const dir = newDir('premier');
  const port = await freePort();
  const configPath = await prepareDataDir(dir, { preferredPorts: [port] });
  assert.equal(configPath, join(dir, 'config.json'));
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(config, {
    host: '127.0.0.1', port, dbPath: 'metrotrack.db',
    tls: { certPath: 'tls/server.crt', keyPath: 'tls/server.key' },
  });
  assert.deepEqual(readdirSync(join(dir, 'tls')).sort(), ['ca.crt', 'ca.key', 'server.crt', 'server.key']);
  const ca = new X509Certificate(readFileSync(join(dir, 'tls', 'ca.crt')));
  const srv = new X509Certificate(readFileSync(join(dir, 'tls', 'server.crt')));
  assert.ok(srv.verify(ca.publicKey));
  // Aucun fichier temporaire laissé.
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'tls']);

  // Second lancement : rien ne change (même port, mêmes certificats), même si le port est pris.
  const edited = { ...config, port: config.port, note: 'modifiée à la main' };
  writeFileSync(configPath, JSON.stringify(edited));
  const before = readFileSync(join(dir, 'tls', 'server.crt'), 'utf8');
  await prepareDataDir(dir, { preferredPorts: [1] });
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), edited);
  assert.equal(readFileSync(join(dir, 'tls', 'server.crt'), 'utf8'), before);
});

test('lancements simultanés : une seule configuration et un seul jeu de certificats, cohérents', async () => {
  const dir = newDir('simultane');
  const port = await freePort();
  await Promise.all([1, 2, 3].map(() => prepareDataDir(dir, { preferredPorts: [port] })));
  const srv = new X509Certificate(readFileSync(join(dir, 'tls', 'server.crt')));
  const ca = new X509Certificate(readFileSync(join(dir, 'tls', 'ca.crt')));
  assert.ok(srv.verify(ca.publicKey));
  assert.ok(srv.checkPrivateKey(createPrivateKey(readFileSync(join(dir, 'tls', 'server.key')))));
  assert.deepEqual(readdirSync(dir).sort(), ['config.json', 'tls']);
});

test('certificat serveur proche de l\'expiration : renouvelé par la MÊME CA ; sinon inchangé', () => {
  const dir = newDir('renouvellement');
  const tlsDir = join(dir, 'tls');
  assert.equal(ensureCertificates(tlsDir), 'crees');
  assert.equal(ensureCertificates(tlsDir), 'inchanges');
  const caBefore = readFileSync(join(tlsDir, 'ca.crt'), 'utf8');
  // Certificat serveur qui expire dans 10 jours (signé par la CA du dossier).
  const ca = { cert: caBefore, key: readFileSync(join(tlsDir, 'ca.key'), 'utf8') };
  const old = generateServerCertificate(ca, { days: 10 });
  writeFileSync(join(tlsDir, 'server.crt'), old.cert);
  writeFileSync(join(tlsDir, 'server.key'), old.key);
  assert.equal(ensureCertificates(tlsDir), 'renouveles');
  const renewed = new X509Certificate(readFileSync(join(tlsDir, 'server.crt')));
  assert.equal(readFileSync(join(tlsDir, 'ca.crt'), 'utf8'), caBefore, 'CA inchangée');
  assert.ok(renewed.verify(new X509Certificate(caBefore).publicKey));
  assert.ok(Date.parse(renewed.validTo) - Date.now() > 800 * 24 * 3600 * 1000);
  assert.ok(renewed.checkPrivateKey(createPrivateKey(readFileSync(join(tlsDir, 'server.key')))));
  // Une autre CA dans le dossier ne doit pas servir : la clé de CA doit correspondre.
  writeFileSync(join(tlsDir, 'ca.key'), generateCa().key);
  writeFileSync(join(tlsDir, 'server.crt'), old.cert);
  assert.throws(() => ensureCertificates(tlsDir), /ne correspond pas/);
});


test('sauvegardes : VACUUM INTO si la dernière a plus de 24 h, 14 gardées, autres fichiers jamais touchés', () => {
  const dir = newDir('sauvegardes');
  mkdirSync(dir);
  const db = openDb(join(dir, 'metrotrack.db'));
  try {
    db.prepare('INSERT INTO stations (name, created_at) VALUES (?, ?)').run('Poste témoin', new Date().toISOString());
    const backups = join(dir, 'sauvegardes');
    const t0 = new Date('2026-11-01T08:00:00Z');
    const first = backupIfDue(db, backups, { now: t0 });
    assert.equal(first, join(backups, backupName(t0)));
    assert.equal(backupName(t0), 'metrotrack-2026-11-01T08-00-00Z.db');
    // La copie est une base valide et complète.
    const copy = new DatabaseSync(first, { readOnly: true });
    assert.equal(copy.prepare('SELECT name FROM stations').get().name, 'Poste témoin');
    copy.close();
    // Moins de 24 h après : rien ; 24 h après : une nouvelle.
    assert.equal(backupIfDue(db, backups, { now: new Date(t0.getTime() + 23 * 3600e3) }), null);
    assert.ok(backupIfDue(db, backups, { now: new Date(t0.getTime() + 24 * 3600e3) }));
    // Fichiers étrangers : jamais comptés ni supprimés.
    writeFileSync(join(backups, 'ma-copie.db'), 'x');
    writeFileSync(join(backups, 'metrotrack-2099-01-01T00-00-00Z.db.tmp'), 'x');
    // 20 jours de plus : il n'en reste que 14, les plus récentes.
    for (let d = 2; d < 22; d++) backupIfDue(db, backups, { now: new Date(t0.getTime() + d * 24 * 3600e3) });
    const list = listBackups(backups);
    assert.equal(list.length, BACKUPS_KEPT);
    assert.equal(list.at(-1).name, backupName(new Date(t0.getTime() + 21 * 24 * 3600e3)));
    assert.equal(list[0].name, backupName(new Date(t0.getTime() + 8 * 24 * 3600e3)));
    assert.ok(existsSync(join(backups, 'ma-copie.db')));
    assert.ok(existsSync(join(backups, 'metrotrack-2099-01-01T00-00-00Z.db.tmp')));
    assert.equal(readdirSync(backups).filter((n) => n.includes(`.${process.pid}.tmp`)).length, 0, 'aucun temporaire laissé');
  } finally {
    db.close();
  }
});

// Requête HTTPS en ne faisant confiance qu'à la CA donnée.
const httpsGet = (port, ca, path = '/') => new Promise((resolve, reject) => {
  const req = request({ host: 'localhost', port, path, ca, agent: false }, (res) => {
    res.resume();
    res.on('end', () => resolve(res));
  });
  req.on('error', reject);
  req.end();
});

test('« server/main.js app » : dossier préparé, HTTPS vérifié avec la CA générée, code d\'installation, sauvegarde au démarrage', { timeout: 30_000 }, async () => {
  const dir = newDir('serveur');
  const port = await freePort();
  const child = spawn(process.execPath, [join(ROOT, 'server', 'main.js'), 'app'], {
    env: { ...process.env, METROTRACK_DATA: dir, METROTRACK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  const deadline = Date.now() + 20_000;
  while (!/sauvegarde de la base/.test(output) && child.exitCode === null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(output, /écoute sur https:\/\/127\.0\.0\.1:/, output);
  assert.match(output, /sauvegarde de la base/, output);
  try {
    const ca = readFileSync(join(dir, 'tls', 'ca.crt'));
    const res = await httpsGet(port, ca);
    assert.equal(res.statusCode, 303); // aucun compte : vers l'assistant
    assert.equal(res.headers.location, '/bienvenue');
    // Code d'installation (D-026) écrit dans le dossier de données et toujours exigé.
    const code = readFileSync(join(dir, 'code-installation.txt'), 'utf8').trim();
    assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
    assert.equal((await httpsGet(port, ca, '/bienvenue?code=AAAA-BBBB-CCCC')).statusCode, 403);
    assert.equal((await httpsGet(port, ca, `/bienvenue?code=${code}`)).statusCode, 200);
    // Une autre CA n'est pas acceptée.
    await assert.rejects(httpsGet(port, generateCa().cert));
    assert.equal(listBackups(join(dir, 'sauvegardes')).length, 1);
    assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).port, port);
  } finally {
    child.kill();
  }
});

test('lanceur-app : prépare le dossier et la base, démarre le serveur « app », le reconnaît, puis l\'arrête', { skip: !isWindows && 'Windows uniquement', timeout: 60_000 }, async () => {
  const { prepare } = await import('../tools/lanceur-app.mjs');
  const { ensureServer, stopServer, serverStatus, listeningPids, processInfo, isOurServer } = await import('../tools/lanceur.mjs');
  const dir = newDir('lanceur');
  const port = await freePort();
  const saved = process.env.METROTRACK_PORT;
  process.env.METROTRACK_PORT = String(port);
  let config;
  try {
    config = await prepare(dir);
  } finally {
    if (saved === undefined) delete process.env.METROTRACK_PORT; else process.env.METROTRACK_PORT = saved;
  }
  assert.equal(config.port, port);
  assert.ok(statSync(join(dir, 'metrotrack.db')).size > 0, 'base créée et migrée par le lanceur');
  const first = await ensureServer(config, { command: 'app' });
  assert.equal(first.started, true);
  try {
    assert.equal(await serverStatus(config), 'notre-serveur');
    assert.deepEqual(listeningPids(port), [first.pid]);
    assert.ok(isOurServer(processInfo(first.pid)), 'reconnu par --arreter');
    assert.equal((await ensureServer(config, { command: 'app' })).started, false);
    assert.match(readFileSync(config.logPath, 'utf8'), /sauvegarde de la base/);
    await assert.rejects(ensureServer(config, { command: 'autre' }), /commande de serveur inconnue/);
  } finally {
    const stop = stopServer(config);
    assert.equal(stop.stopped, true, stop.message);
  }
});
