// Vérification indépendante de l'étape U7 (testeur), en complément de u7-assistant et u7-donnees :
// - migration 008 sur une base v7 EXISTANTE (comptes, sessions, données) : rien n'est perdu, pas
//   d'assistant, la session déjà ouverte reste valide ; base v7 sans compte → assistant ;
// - premier compte : mot de passe compté en NFC (11 caractères NFC = 13 en NFD : refusé),
//   confirmation saisie en NFD acceptée, connexion ensuite en NFD comme en NFC ; corps trop gros ;
//   envois simultanés avec des jetons DIFFÉRENTS (onglets distincts) : un seul compte, jamais de 5xx
//   hors 503 (file argon2 pleine) ;
// - Réglages : doublon entouré d'espaces, compte désactivé qui ne peut plus se connecter, et la
//   course « compte désactivé pendant le hachage de son ajout de collègue » (corrigée : l'auteur est
//   revérifié actif dans la transaction).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../server/db.js';
import { createFrameServer } from '../server/http.js';
import { hashPassword } from '../server/password.js';
import { createSession, csrfTokenFor } from '../server/sessions.js';
import { makeTestCerts } from './tls-fixture.js';

const MIGRATIONS = join(import.meta.dirname, '..', 'server', 'migrations');
const T0 = '2026-11-28T08:00:00.000Z';
const CSRF_COOKIE = '__Host-mt_login_csrf';
const SESSION = '__Host-mt_session';
const FORM_TYPE = { 'Content-Type': 'application/x-www-form-urlencoded' };
let dir, certs;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-u7v-'));
  certs = makeTestCerts(dir);
});
after(() => rmSync(dir, { recursive: true, force: true }));

// ---------------------------------------------------------------- outils

async function startServer(db) {
  const logs = [];
  const server = createFrameServer(db, { tls: { cert: certs.cert, key: certs.key }, log: (l) => logs.push(l), loginFailureDelayMs: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const send = ({ method = 'GET', path = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== undefined) h['Content-Length'] = Buffer.byteLength(body);
    const req = request({ host: '127.0.0.1', port, path, method, headers: h, ca: certs.ca, agent: false, servername: 'localhost' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const stop = () => {
    server.closeAllConnections();
    server.close();
  };
  // code : code d'installation du serveur (aller-retour 2 : exigé par /bienvenue), null une fois utilisé.
  return { port, origin: `https://127.0.0.1:${port}`, send, stop, logs, code: () => server.setupCode };
}

function form(fields) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) params.append(name, value);
  return params.toString();
}
function cookie(res, name) {
  const line = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(';')[0] : null;
}

/** POST /bienvenue avec un jeton propre à cet envoi (comme un onglet distinct). */
async function postWelcome(srv, fields) {
  const code = srv.code();
  const csrf = cookie(await srv.send({ path: `/bienvenue?code=${code}` }), CSRF_COOKIE);
  return srv.send({
    method: 'POST', path: '/bienvenue',
    headers: { ...FORM_TYPE, Origin: srv.origin, Cookie: `${CSRF_COOKIE}=${csrf}` },
    body: form({ csrf, code, ...fields }),
  });
}

async function login(srv, username, password) {
  const csrf = cookie(await srv.send({ path: '/login' }), CSRF_COOKIE);
  const res = await srv.send({
    method: 'POST', path: '/login', headers: { ...FORM_TYPE, Origin: srv.origin, Cookie: `${CSRF_COOKIE}=${csrf}` },
    body: form({ csrf, username, password }),
  });
  return { status: res.status, location: res.headers.location, token: cookie(res, SESSION) };
}

function postAs(srv, token, path, fields) {
  return srv.send({
    method: 'POST', path, headers: { ...FORM_TYPE, Origin: srv.origin, Cookie: `${SESSION}=${token}` },
    body: form({ csrf: csrfTokenFor(token), ...fields }),
  });
}

/** Base en version 7 (migrations 001 à 007), avec ou sans compte. */
function makeV7(path) {
  const v7 = new DatabaseSync(path);
  v7.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS).filter((f) => /^00[1-7]_/.test(f)).sort()) {
    v7.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  v7.exec('PRAGMA user_version = 7');
  v7.prepare("INSERT INTO stations (id, name, created_at) VALUES (1, 'Atelier', ?)").run(T0);
  v7.prepare("INSERT INTO readers (id, station_id, aead_key, active, created_at, name) VALUES (1, 1, ?, 1, ?, 'Boîtier atelier')").run(Buffer.alloc(32, 1), T0);
  v7.prepare("INSERT INTO items (id, uid_nfc, name, created_at, updated_at) VALUES (1, '04A1B2C3', 'Multimètre', ?, ?)").run(T0, T0);
  v7.prepare("INSERT INTO scans (reader_id, station_id, uid_nfc, counter, received_at) VALUES (1, 1, '04A1B2C3', 1, ?)").run(T0);
  return v7;
}

const TABLES = ['users', 'sessions', 'stations', 'readers', 'items', 'scans', 'location_corrections', 'audit_log'];
// must_change_password : colonne ajoutée par la migration 009 (0 pour les comptes existants), hors comparaison.
const dump = (db) => JSON.stringify(TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()
  .map(({ must_change_password: mustChange, ...row }) => (mustChange === undefined || mustChange === 0 ? row : { ...row, mustChange }))));
const schemaOf = (db, type) => db.prepare('SELECT name, sql FROM sqlite_schema WHERE type = ? ORDER BY name').all(type).map((r) => ({ ...r }));

// ---------------------------------------------------------------- migration 008 sur une base v7

test('migration 008 sur une base v7 avec comptes : version 8, données et sessions intactes, pas d\'assistant, session ouverte valide', async () => {
  const path = join(dir, 'v7-comptes.db');
  const v7 = makeV7(path);
  const hash = await hashPassword('Phrase de passe existante');
  v7.prepare("INSERT INTO users (id, username, password_hash, active, created_at) VALUES (1, 'alice', ?, 1, ?), (2, 'ancien', ?, 0, ?)").run(hash, T0, hash, T0);
  const token = createSession(v7, 1);
  const before = dump(v7);
  const triggers = schemaOf(v7, 'trigger');
  const views = schemaOf(v7, 'view');
  const indexes = schemaOf(v7, 'index');
  v7.close();

  const db = openDb(path);
  const srv = await startServer(db);
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9);
    assert.equal(dump(db), before, 'aucune donnée modifiée');
    assert.deepEqual(schemaOf(db, 'trigger'), triggers);
    assert.deepEqual(schemaOf(db, 'view'), views);
    assert.deepEqual(schemaOf(db, 'index'), indexes);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings').get().n, 0, 'aucun nom de site après migration');
    // Des comptes existent : pas d'assistant, /bienvenue n'existe pas, la session reste valide.
    const anon = await srv.send({ path: '/' });
    assert.equal(anon.status, 303);
    assert.equal(anon.headers.location, '/login');
    assert.equal((await srv.send({ path: '/bienvenue' })).status, 404);
    const home = await srv.send({ path: '/', headers: { Cookie: `${SESSION}=${token}` } });
    assert.equal(home.status, 200);
    assert.match(home.body, /Multimètre|Atelier/);
    // Le compte existant se connecte toujours ; le compte inactif, non.
    assert.equal((await login(srv, 'alice', 'Phrase de passe existante')).location, '/');
    assert.notEqual((await login(srv, 'ancien', 'Phrase de passe existante')).status, 303);
    // Le nom du site se donne ensuite depuis Réglages et apparaît dans la barre.
    const renamed = await postAs(srv, token, '/reglages/site', { site: 'Site migré' });
    assert.equal(renamed.status, 303);
    assert.match((await srv.send({ path: '/inventaire', headers: { Cookie: `${SESSION}=${token}` } })).body, /Site migré/);
  } finally {
    srv.stop();
    db.close();
  }
  // Réouverture : la migration n'est pas rejouée (le nom reste).
  const again = openDb(path);
  try {
    assert.equal(again.prepare('PRAGMA user_version').get().user_version, 9);
    assert.equal(again.prepare("SELECT value FROM settings WHERE key = 'site_name'").get().value, 'Site migré');
  } finally {
    again.close();
  }
});

test('migration 008 sur une base v7 SANS compte (installée par dev-seed, par exemple) : l\'assistant s\'ouvre, les données restent', async () => {
  const path = join(dir, 'v7-vide.db');
  makeV7(path).close();
  const db = openDb(path);
  const srv = await startServer(db);
  try {
    const res = await srv.send({ path: '/inventaire' });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, '/bienvenue');
    const welcome = await srv.send({ path: '/bienvenue' });
    assert.equal(welcome.status, 200);
    const created = await postWelcome(srv, { username: 'premier', password: 'Une phrase de passe solide', confirm: 'Une phrase de passe solide' });
    assert.equal(created.headers.location, '/bienvenue/site?ok=compte');
    // Les postes déjà présents sont proposés comme « déjà créés » ; « Continuer » suffit.
    const token = cookie(created, SESSION);
    const stations = await srv.send({ path: '/bienvenue/postes', headers: { Cookie: `${SESSION}=${token}` } });
    assert.match(stations.body, /Déjà créé/);
    assert.match(stations.body, /Atelier/);
    const next = await postAs(srv, token, '/bienvenue/postes', { poste: '', action: 'continuer' });
    assert.equal(next.headers.location, '/bienvenue/lecteurs');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scans').get().n, 1);
  } finally {
    srv.stop();
    db.close();
  }
});

// ---------------------------------------------------------------- premier compte : NFC, taille, concurrence

test('premier compte : longueur comptée en NFC, confirmation en NFD acceptée, connexion en NFD et en NFC ; corps trop gros → 413', async () => {
  const db = openDb(join(dir, 'nfc.db'));
  const srv = await startServer(db);
  try {
    // « été café ab » : 11 caractères en NFC, 14 points de code en NFD → refusé (11 saisis).
    const shortNfd = 'été café ab';
    assert.equal([...shortNfd].length, 14);
    const short = await postWelcome(srv, { username: 'claire', password: shortNfd, confirm: shortNfd });
    assert.equal(short.status, 400);
    assert.match(short.body, /au moins 12 caractères \(11 saisis\)/);
    // Corps au-delà de 12 Kio (plafond des formulaires de compte) : 413, rien n'est créé.
    const big = await postWelcome(srv, { username: 'claire', password: 'x'.repeat(13000), confirm: '' });
    assert.equal(big.status, 413);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);
    // Mot de passe saisi précomposé, confirmation décomposée : même mot de passe.
    const nfc = 'Mot de passe été café';
    const nfd = nfc.normalize('NFD');
    assert.notEqual(nfc, nfd);
    const ok = await postWelcome(srv, { username: 'claire', password: nfc, confirm: nfd });
    assert.equal(ok.status, 303, ok.body);
    assert.equal(ok.headers.location, '/bienvenue/site?ok=compte');
    // Compte de l'assistant, installation pas finie (aucun poste) : reprise à l'étape du site.
    assert.equal((await login(srv, 'claire', nfd)).location, '/bienvenue/site');
    assert.equal((await login(srv, 'CLAIRE', nfc)).location, '/bienvenue/site'); // identifiant sans casse, comme la connexion
  } finally {
    srv.stop();
    db.close();
  }
});

test('premier compte : 12 onglets (jetons différents) envoient en même temps → un seul compte ; réponses 303 ou 503, jamais d\'erreur serveur', async () => {
  const db = openDb(join(dir, 'concurrence.db'));
  const srv = await startServer(db);
  try {
    const password = 'Une phrase de passe solide';
    const code = srv.code();
    const tokens = await Promise.all(Array.from({ length: 12 }, async () => cookie(await srv.send({ path: `/bienvenue?code=${code}` }), CSRF_COOKIE)));
    assert.equal(new Set(tokens).size, 12);
    const results = await Promise.all(tokens.map((csrf, i) => srv.send({
      method: 'POST', path: '/bienvenue',
      headers: { ...FORM_TYPE, Origin: srv.origin, Cookie: `${CSRF_COOKIE}=${csrf}` },
      body: form({ csrf, code, username: `admin${i}`, password, confirm: password }),
    })));
    const summary = JSON.stringify(results.map((r) => [r.status, r.headers.location ?? null]));
    const winners = results.filter((r) => r.headers.location === '/bienvenue/site?ok=compte');
    assert.equal(winners.length, 1, summary);
    for (const r of results) {
      assert.ok(r.status === 303 || r.status === 503, summary);
      if (r.status === 303 && r !== winners[0]) assert.equal(r.headers.location, '/login?info=compte', summary);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.create'").get().n, 1);
  } finally {
    srv.stop();
    db.close();
  }
});

// ---------------------------------------------------------------- réglages › comptes

test('réglages › comptes : doublon entouré d\'espaces refusé ; compte désactivé : connexion refusée, identifiant non réutilisable', async () => {
  const db = openDb(join(dir, 'comptes.db'));
  const srv = await startServer(db);
  try {
    const hash = await hashPassword('Phrase de passe alice');
    db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'alice', ?, ?)").run(hash, T0);
    const alice = createSession(db, 1);
    const add = (username, password = 'Mot de passe initial Bob') => postAs(srv, alice, '/reglages/comptes', { username, password, confirm: password });
    assert.equal((await add('Bob')).status, 303);
    for (const dup of ['bob', ' BOB ', 'Alice']) {
      const res = await add(dup);
      assert.equal(res.status, 400, dup);
      assert.match(res.body, /Cet identifiant est déjà utilisé/, dup);
    }
    const bobId = db.prepare("SELECT id FROM users WHERE username = 'Bob'").get().id;
    assert.equal((await login(srv, 'bob', 'Mot de passe initial Bob')).location, '/');
    assert.equal((await postAs(srv, alice, `/reglages/comptes/${bobId}/desactiver`, {})).status, 303);
    const refused = await login(srv, 'Bob', 'Mot de passe initial Bob');
    assert.equal(refused.token, null);
    assert.notEqual(refused.location, '/');
    assert.equal((await add('bob')).status, 400); // l'identifiant reste pris par le compte désactivé
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 2);
  } finally {
    srv.stop();
    db.close();
  }
});

// BUG CONSTATÉ (U7, testeur), CORRIGÉ : addAccountAction (server/web.js) vérifie la session AVANT
// le hachage argon2 ; createAccount (server/accounts.js) revérifie désormais, dans la transaction,
// que l'auteur est toujours actif. Un compte désactivé pendant le hachage ne crée donc rien.
test('course : un compte désactivé pendant le hachage de son ajout de collègue ne crée aucun compte', async () => {
  const db = openDb(join(dir, 'course.db'));
  const srv = await startServer(db);
  try {
    const hash = await hashPassword('Phrase de passe alice');
    db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'alice', ?, ?), (2, 'carol', ?, ?)").run(hash, T0, hash, T0);
    const alice = createSession(db, 1);
    const carol = createSession(db, 2);
    const password = 'Mot de passe de Mallory';
    const adding = postAs(srv, carol, '/reglages/comptes', { username: 'mallory', password, confirm: password });
    await new Promise((resolve) => setTimeout(resolve, 15)); // l'ajout est en cours de hachage
    const deactivated = await postAs(srv, alice, '/reglages/comptes/2/desactiver', {});
    assert.equal(deactivated.status, 303);
    await adding;
    assert.equal(db.prepare('SELECT active FROM users WHERE id = 2').get().active, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'mallory'").get().n, 0, 'compte créé par un auteur désactivé');
  } finally {
    srv.stop();
    db.close();
  }
});
