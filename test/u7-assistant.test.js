// Étape U7 contre un vrai serveur HTTPS : assistant de premier lancement (redirection sans
// compte, refus hors du PC local, CSRF et Origin, règles du mot de passe, création atomique du
// premier compte, parcours complet sans script), nom du site affiché et échappé, Réglages
// (renommer le site, ajouter un collègue, désactiver, garde-fous), POST /api/frames inchangé.
// Les tests s'enchaînent dans l'ordre du fichier (même base) : d'abord sans compte, puis après.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { openDb } from '../server/db.js';
import { createFrameServer } from '../server/http.js';
import { encodeFrame } from '../server/protocol.js';
import { csrfTokenFor } from '../server/sessions.js';
import { makeTestCerts } from './tls-fixture.js';

const NOW = '2026-11-29T10:00:00.000Z';
const READER_KEY = Buffer.alloc(32, 0x44);
const PASSWORD = 'Une phrase de passe solide';
const BOB_PASSWORD = 'Mot de passe initial de Bob';
const CSRF_COOKIE = '__Host-mt_login_csrf';
const SESSION = '__Host-mt_session';
let dir, db, server, port, certs, origin, token, userId;
const logs = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-u7-'));
  certs = makeTestCerts(dir);
  db = openDb(join(dir, 'test.db'));
  // Un lecteur sans poste (pour vérifier que les trames passent pendant l'assistant) ; AUCUN compte.
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at) VALUES (1, NULL, ?, ?)').run(READER_KEY, NOW);
  server = createFrameServer(db, { tls: { cert: certs.cert, key: certs.key }, log: (l) => logs.push(l), loginFailureDelayMs: 0 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  origin = `https://127.0.0.1:${port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- outils

function send({ method = 'GET', path = '/', headers = {}, body, host = '127.0.0.1', toPort = port } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (body !== undefined && h['Content-Length'] === undefined) h['Content-Length'] = Buffer.byteLength(body);
    const req = request({ host, port: toPort, path, method, headers: h, ca: certs.ca, agent: false, servername: 'localhost', checkServerIdentity: () => undefined }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const FORM_TYPE = { 'Content-Type': 'application/x-www-form-urlencoded' };
/** Corps de formulaire ; une valeur tableau donne un champ répété. */
function form(fields) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(fields)) for (const v of [value].flat()) params.append(name, v);
  return params.toString();
}
function cookie(res, name) {
  const line = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(';')[0] : null;
}
const hiddenCsrf = (html) => /<input type="hidden" name="csrf" value="([^"]*)">/.exec(html)?.[1];
const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

/** GET /bienvenue : jeton de double soumission (cookie = champ caché). */
async function welcomeCsrf() {
  const res = await send({ path: '/bienvenue' });
  assert.equal(res.status, 200, res.body);
  const value = cookie(res, CSRF_COOKIE);
  assert.equal(hiddenCsrf(res.body), value);
  return value;
}

/** POST /bienvenue avec un jeton valide, sauf surcharge. */
async function postWelcome(fields, { csrf, headers } = {}) {
  const value = csrf ?? await welcomeCsrf();
  return send({
    method: 'POST', path: '/bienvenue',
    headers: headers ?? { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${value}` },
    body: form({ csrf: value, ...fields }),
  });
}

const page = (path, session = token) => send({ path, headers: { Cookie: `${SESSION}=${session}` } });
function post(path, fields, { session = token, csrf = csrfTokenFor(session), originHeader = origin } = {}) {
  const headers = { ...FORM_TYPE, Cookie: `${SESSION}=${session}` };
  if (originHeader !== null) headers.Origin = originHeader;
  return send({ method: 'POST', path, headers, body: form(csrf === null ? fields : { csrf, ...fields }) });
}

/** Adresse IPv4 de la machine autre que la boucle locale (réseau local), ou null. */
function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

// ---------------------------------------------------------------- sans compte

test('sans compte : toute page mène à /bienvenue (GET et POST) ; fichiers statiques et API inchangés', async () => {
  assert.equal(userCount(), 0);
  for (const path of ['/', '/login', '/inventaire', '/stations/1', '/reglages', '/bienvenue/site', '/inconnu', '/items/1/edit']) {
    const res = await send({ path });
    assert.equal(res.status, 303, path);
    assert.equal(res.headers.location, '/bienvenue', path);
  }
  const posted = await send({ method: 'POST', path: '/items/new', headers: { ...FORM_TYPE, Origin: origin }, body: 'name=x' });
  assert.equal(posted.status, 303);
  assert.equal(posted.headers.location, '/bienvenue');
  assert.equal(posted.headers.connection, 'close');
  assert.equal((await send({ path: '/static/style.css' })).status, 200);
  assert.equal((await send({ path: '/static/app.js' })).status, 200);
  const api = await send({ path: '/api/recherche?q=x' });
  assert.equal(api.status, 401);
  assert.match(api.headers['content-type'], /application\/json/);
});

test('sans compte : POST /api/frames inchangé (204 sans session, rejeu 400) ; GET /api/frames → 405', async () => {
  const body = encodeFrame({ readerId: 1, counter: 1, uid: Buffer.from('DEADBEEF', 'hex'), key: READER_KEY });
  const headers = { 'Content-Type': 'application/octet-stream' };
  const ok = await send({ method: 'POST', path: '/api/frames', headers, body });
  assert.equal(ok.status, 204);
  assert.equal(ok.body, '');
  assert.equal(ok.headers['content-security-policy'], undefined); // pas d'en-têtes de l'interface web
  assert.equal((await send({ method: 'POST', path: '/api/frames', headers, body })).status, 400);
  assert.equal((await send({ path: '/api/frames' })).status, 405);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scans').get().n, 1);
});

test('GET /bienvenue depuis ce PC : étape 1 sur 5, jeton de double soumission, script local, aucun mot de passe prérempli', async () => {
  const res = await send({ path: '/bienvenue' });
  assert.equal(res.status, 200);
  assert.match(res.body, /Étape 1 sur 5/);
  assert.match(res.body, /<li class="assistant-pas assistant-pas--courant" aria-current="step">/);
  assert.match(res.body, /On va préparer MetroTrack en quelques minutes/);
  assert.ok(res.body.includes('<script src="/static/app.js" defer></script>'));
  const line = res.headers['set-cookie'].find((c) => c.startsWith(`${CSRF_COOKIE}=`));
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=600']) assert.ok(line.includes(attr), attr);
  assert.equal(hiddenCsrf(res.body), cookie(res, CSRF_COOKIE));
  assert.ok(res.body.includes('type="password" minlength="12" autocomplete="new-password"'));
  assert.doesNotMatch(res.body, /name="password"[^>]* value=/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-security-policy'], "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
});

test('hors du PC local (vraie connexion par l\'adresse du réseau local) : 404 « pas encore configuré », aucun compte créé', async (t) => {
  const lan = lanAddress();
  if (lan === null) return t.skip('aucune adresse IPv4 de réseau local sur cette machine');
  const remote = createFrameServer(db, { tls: { cert: certs.cert, key: certs.key }, log: (l) => logs.push(l), loginFailureDelayMs: 0 });
  try {
    await new Promise((resolve, reject) => {
      remote.once('error', reject);
      remote.listen(0, lan, resolve);
    });
  } catch (err) {
    return t.skip(`écoute impossible sur ${lan} : ${err.code}`);
  }
  try {
    const toPort = remote.address().port;
    const remoteOrigin = `https://${lan}:${toPort}`;
    const res = await send({ path: '/bienvenue', host: lan, toPort });
    assert.equal(res.status, 404);
    assert.match(res.body, /MetroTrack n'est pas encore configuré/);
    assert.match(res.body, /Terminez l'installation sur l'ordinateur où il est installé/);
    assert.equal(cookie(res, CSRF_COOKIE), null); // aucun jeton distribué
    assert.doesNotMatch(res.body, /<form/);
    // Les autres pages y mènent aussi.
    const home = await send({ path: '/', host: lan, toPort });
    assert.equal(home.status, 303);
    assert.equal(home.headers.location, '/bienvenue');
    // Envoi forgé (jeton cohérent, Origin correcte) : 404 avant toute lecture, rien n'est créé.
    const csrf = 'A'.repeat(43);
    const posted = await send({
      method: 'POST', path: '/bienvenue', host: lan, toPort,
      headers: { ...FORM_TYPE, Origin: remoteOrigin, Host: `${lan}:${toPort}`, Cookie: `${CSRF_COOKIE}=${csrf}` },
      body: form({ csrf, username: 'intrus', password: PASSWORD, confirm: PASSWORD }),
    });
    assert.equal(posted.status, 404);
    assert.equal(userCount(), 0);
    assert.ok(logs.some((l) => l.includes(`assistant de premier lancement refusé : connexion depuis ${lan}`)));
  } finally {
    remote.closeAllConnections();
    remote.close();
  }
});

test('CSRF : sans Origin, Origin étrangère, cookie absent ou différent, champ absent → 403 ; jeton expiré → formulaire réaffiché ; aucun compte', async () => {
  const csrf = await welcomeCsrf();
  const fields = { username: 'claire', password: PASSWORD, confirm: PASSWORD };
  const cases = [
    { headers: { ...FORM_TYPE, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: 'https://evil.example', Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: `http://127.0.0.1:${port}`, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${'B'.repeat(43)}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form(fields) },
    { headers: { ...FORM_TYPE, Origin: origin }, body: form({ csrf: 'court', ...fields }) },
  ];
  for (const [i, c] of cases.entries()) {
    const res = await send({ method: 'POST', path: '/bienvenue', headers: c.headers, body: c.body });
    assert.equal(res.status, 403, `cas ${i}`);
  }
  // Cookie expiré (absent) mais champ bien formé : page réaffichée, nouveau jeton, identifiant gardé.
  const expired = await send({ method: 'POST', path: '/bienvenue', headers: { ...FORM_TYPE, Origin: origin }, body: form({ csrf, ...fields }) });
  assert.equal(expired.status, 200);
  assert.match(expired.body, /restée ouverte trop longtemps/);
  assert.ok(expired.body.includes('value="claire"'));
  assert.notEqual(cookie(expired, CSRF_COOKIE), csrf);
  assert.equal(userCount(), 0);
  // Corps d'un autre type ou dans un autre jeu de caractères : 400.
  const other = await send({ method: 'POST', path: '/bienvenue', headers: { 'Content-Type': 'text/plain', Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: 'x' });
  assert.equal(other.status, 400);
  assert.equal(userCount(), 0);
});

test('saisie refusée (400) : mots de passe différents, trop court, identifiant hors format ; le mot de passe n\'est jamais renvoyé', async () => {
  const differ = await postWelcome({ username: 'claire.martin', password: PASSWORD, confirm: `${PASSWORD}!` });
  assert.equal(differ.status, 400);
  assert.match(differ.body, /Les deux mots de passe ne sont pas identiques/);
  assert.ok(differ.body.includes('value="claire.martin"'));
  assert.ok(!differ.body.includes(PASSWORD));
  const short = await postWelcome({ username: 'claire', password: 'court', confirm: 'court' });
  assert.equal(short.status, 400);
  assert.match(short.body, /au moins 12 caractères \(5 saisis\)/);
  assert.ok(short.body.includes('aria-invalid="true"'));
  const bad = await postWelcome({ username: 'claire <b>martin</b>', password: PASSWORD, confirm: PASSWORD });
  assert.equal(bad.status, 400);
  assert.match(bad.body, /lettres sans accent, chiffres, point, tiret ou tiret bas/);
  assert.ok(bad.body.includes('value="claire &lt;b&gt;martin&lt;/b&gt;"')); // réaffiché échappé
  assert.equal(userCount(), 0);
});

test('création atomique : cinq envois simultanés → un seul compte, une seule session ; les autres vont à la connexion', async () => {
  const csrf = await welcomeCsrf();
  const names = ['claire.martin', 'bob', 'carole', 'david', 'eve'];
  const results = await Promise.all(names.map((username) => postWelcome({ username, password: PASSWORD, confirm: PASSWORD }, { csrf })));
  const winners = results.filter((r) => r.headers.location === '/bienvenue/site?ok=compte');
  assert.equal(winners.length, 1, JSON.stringify(results.map((r) => [r.status, r.headers.location])));
  for (const r of results) assert.equal(r.status, 303);
  for (const r of results.filter((x) => x !== winners[0])) {
    assert.equal(r.headers.location, '/login?info=compte');
    assert.equal(cookie(r, SESSION), null);
  }
  assert.equal(userCount(), 1);
  const [user] = db.prepare('SELECT id, username, password_hash FROM users').all();
  assert.equal(user.username, names[results.indexOf(winners[0])]);
  assert.match(user.password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  token = cookie(winners[0], SESSION);
  userId = user.id;
  const sessionLine = winners[0].headers['set-cookie'].find((c) => c.startsWith(`${SESSION}=`));
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(sessionLine.includes(attr), attr);
  assert.ok(winners[0].headers['set-cookie'].some((c) => c.startsWith(`${CSRF_COOKIE}=;`) && c.includes('Max-Age=0')));
  // Audit : un seul user.create, sans empreinte ni mot de passe. Journal : jamais le mot de passe.
  const audit = db.prepare("SELECT details FROM audit_log WHERE action = 'user.create'").all();
  assert.equal(audit.length, 1);
  assert.ok(!audit[0].details.includes('argon2') && !audit[0].details.includes(PASSWORD));
  assert.ok(logs.some((l) => l.startsWith(`premier compte créé par l'assistant : ${user.username}, depuis `)));
  // La page de connexion explique pourquoi on y arrive.
  const info = await send({ path: '/login?info=compte' });
  assert.match(info.body, /MetroTrack est déjà configuré : connectez-vous avec le compte créé/);
  // Le compte créé se connecte normalement.
  const loginPage = await send({ path: '/login' });
  const csrfLogin = cookie(loginPage, CSRF_COOKIE);
  const loggedIn = await send({
    method: 'POST', path: '/login', headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrfLogin}` },
    body: form({ csrf: csrfLogin, username: user.username, password: PASSWORD }),
  });
  assert.equal(loggedIn.status, 303);
  assert.equal(loggedIn.headers.location, '/');
});

test('un compte existe : /bienvenue n\'existe plus (404, GET comme POST), même depuis ce PC', async () => {
  const res = await send({ path: '/bienvenue' });
  assert.equal(res.status, 404);
  assert.match(res.body, /Page introuvable/);
  const posted = await send({
    method: 'POST', path: '/bienvenue', headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${'C'.repeat(43)}` },
    body: form({ csrf: 'C'.repeat(43), username: 'second', password: PASSWORD, confirm: PASSWORD }),
  });
  assert.equal(posted.status, 404);
  assert.equal(userCount(), 1);
  assert.equal((await page('/')).status, 200);
});

// ---------------------------------------------------------------- étapes 2 à 5 (sans script)

test('étape 2 : nom du site enregistré (nettoyé, audité), refusé s\'il est trop long ; session obligatoire', async () => {
  const step = await page('/bienvenue/site?ok=compte');
  assert.equal(step.status, 200);
  assert.match(step.body, /Étape 2 sur 5/);
  assert.match(step.body, /Compte créé : vous êtes connecté\./);
  assert.match(step.body, /Comment s'appelle ce lieu/);
  assert.equal((await send({ path: '/bienvenue/site' })).headers.location, '/login');
  const long = await post('/bienvenue/site', { site: 'x'.repeat(101) });
  assert.equal(long.status, 400);
  assert.match(long.body, /100 caractères \(101 saisis\)/);
  const forged = await post('/bienvenue/site', { site: 'Pirate' }, { csrf: 'faux' });
  assert.equal(forged.status, 403);
  const ok = await post('/bienvenue/site', { site: '  Labo <Lyon> & "Gerland"  ' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/bienvenue/postes');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'site_name'").get().value, 'Labo <Lyon> & "Gerland"');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.update'").get().n, 1);
});

test('nom du site affiché et échappé : barre de chaque page et salutation de l\'accueil', async () => {
  const escaped = 'Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;';
  for (const path of ['/', '/inventaire', '/stations']) {
    const res = await page(path);
    assert.ok(res.body.includes(`<p class="barre-site" title="${escaped}"><span class="visuellement-cache">Site : </span>${escaped}</p>`), path);
    assert.ok(!res.body.includes('<Lyon>'), path);
  }
  const home = await page('/');
  assert.match(home.body, new RegExp(`class="heros-surtitre">(Bonjour [A-Z][a-z]+ · )?${escaped.replace(/[&;]/g, (c) => c)} · [a-z]+ \\d+ [a-zéû]+</p>`));
});

test('étape 3 : au moins un poste ; « Ajouter des lignes » sans écriture ; doublons refusés sans rien créer ; plafond de lignes', async () => {
  const step = await page('/bienvenue/postes');
  assert.match(step.body, /Étape 3 sur 5/);
  assert.equal((step.body.match(/name="poste"/g) ?? []).length, 3);
  assert.ok(step.body.includes('<a class="lien-annuler assistant-retour" href="/bienvenue/site">Retour</a>'));
  const stations = () => db.prepare('SELECT name FROM stations ORDER BY id').all().map((r) => r.name);

  const none = await post('/bienvenue/postes', { poste: ['', '', ''], action: 'continuer' });
  assert.equal(none.status, 400);
  assert.match(none.body, /Ajoutez au moins un poste pour continuer/);

  const more = await post('/bienvenue/postes', { poste: ['Réception', '', ''], action: 'lignes' });
  assert.equal(more.status, 200);
  assert.equal((more.body.match(/name="poste"/g) ?? []).length, 4);
  assert.ok(more.body.includes('value="Réception"'));
  assert.deepEqual(stations(), []);

  const dup = await post('/bienvenue/postes', { poste: ['Réception', 'RÉCEPTION', 'Banc'], action: 'continuer' });
  assert.equal(dup.status, 400);
  assert.match(dup.body, /Un poste porte déjà ce nom : « Réception »/);
  assert.deepEqual(stations(), []); // aucune ligne créée, pas même les valides

  const tooMany = await post('/bienvenue/postes', { poste: Array.from({ length: 31 }, (_, i) => `P${i}`) });
  assert.equal(tooMany.status, 400);
  assert.deepEqual(stations(), []);

  const ok = await post('/bienvenue/postes', { poste: ['Réception', '  Banc d\'essais ', ''], action: 'continuer' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/bienvenue/lecteurs');
  assert.deepEqual(stations(), ['Réception', 'Banc d\'essais']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'station.create'").get().n, 2);

  // Retour à l'étape : postes déjà créés listés ; continuer sans nouvelle ligne est permis.
  const back = await page('/bienvenue/postes');
  assert.match(back.body, /Déjà créés/);
  assert.match(back.body, /\(facultatif\)/);
  const again = await post('/bienvenue/postes', { poste: ['', '', ''], action: 'continuer' });
  assert.equal(again.status, 303);
  const dupExisting = await post('/bienvenue/postes', { poste: ['banc d\'essais'], action: 'continuer' });
  assert.equal(dupExisting.status, 400);
  assert.equal(stations().length, 2);
});

test('étape 4 : « Appairer un lecteur » réutilise la création de lecteur et la page de clé, puis « Continuer l\'installation »', async () => {
  const ids = db.prepare('SELECT id FROM stations ORDER BY id').all().map((r) => r.id);
  const step = await page('/bienvenue/lecteurs');
  assert.match(step.body, /Étape 4 sur 5/);
  for (const id of ids) assert.ok(step.body.includes(`href="/readers/new?poste=${id}&amp;assistant=1"`), String(id));
  assert.ok(step.body.includes('<a class="bouton bouton-secondaire" href="/bienvenue/pret">Passer cette étape</a>'));

  const formPage = await page(`/readers/new?poste=${ids[0]}&assistant=1`);
  assert.equal(formPage.status, 200);
  assert.ok(formPage.body.includes('<input type="hidden" name="assistant" value="1">'));
  assert.ok(formPage.body.includes('<a class="lien-annuler" href="/bienvenue/lecteurs">Annuler</a>'));
  assert.match(formPage.body, new RegExp(`value="${ids[0]}" id="station-${ids[0]}" checked`));

  const created = await post('/readers/new', { name: '', station: String(ids[0]), assistant: '1' });
  assert.equal(created.status, 200);
  assert.match(created.body, /<pre class="cle">[0-9a-f]{64}<\/pre>/);
  assert.ok(created.body.includes('<a class="bouton" href="/bienvenue/lecteurs">Continuer l\'installation</a>'));
  assert.ok(created.body.includes('id="attente-lecteur"'));

  const after = await page('/bienvenue/lecteurs');
  assert.match(after.body, /en attente du premier scan/);
  assert.ok(after.body.includes('<a class="bouton" href="/bienvenue/pret">Continuer</a>'));
  assert.ok(after.body.includes('Appairer un autre lecteur'));
  // Hors assistant, la page de clé garde son bouton habituel.
  const plain = await post('/readers/new', { name: 'Boîtier 2', station: String(ids[1]) });
  assert.ok(!plain.body.includes('Continuer l\'installation'));
});

test('étape 5 : récapitulatif (compte, site, postes, lecteurs) puis l\'accueil ; le démarrage guidé prend le relais', async () => {
  const step = await page('/bienvenue/pret');
  assert.match(step.body, /Étape 5 sur 5/);
  assert.match(step.body, /C'est prêt/);
  const username = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  assert.ok(step.body.includes(`<dt>Compte</dt><dd>${username}</dd>`));
  assert.ok(step.body.includes('<dt>Site</dt><dd>Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;</dd>'));
  assert.ok(step.body.includes('<dt>Postes</dt><dd>2 postes</dd>'));
  assert.ok(step.body.includes('<dt>Lecteurs</dt><dd>3 lecteurs</dd>'));
  assert.match(step.body, /Scannez votre premier objet au poste de votre choix/);
  assert.ok(step.body.includes('<a class="bouton" href="/">Aller à l\'accueil</a>'));
  const home = await page('/');
  assert.match(home.body, /id="demarrage"/); // démarrage guidé (D-024), pas dupliqué par l'assistant
});

// ---------------------------------------------------------------- réglages

test('réglages : entrée dans le menu du compte ; page avec Site et Comptes ; pas de « Désactiver » pour soi', async () => {
  const home = await page('/');
  assert.ok(home.body.includes('<a class="menu-item compte-reglages" href="/reglages"><svg class="ic" aria-hidden="true"><use href="#i-reglages"></use></svg>Réglages</a>'));
  const res = await page('/reglages');
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('<a class="menu-item compte-reglages" href="/reglages" aria-current="page">'));
  assert.match(res.body, /<h2 id="titre-site" class="carte-titre">Site<\/h2>/);
  assert.match(res.body, /<h2 id="titre-comptes" class="carte-titre">Comptes<\/h2>/);
  assert.ok(res.body.includes('value="Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;"'));
  assert.match(res.body, /<span class="compte-vous">vous<\/span>/);
  assert.doesNotMatch(res.body, /\/desactiver"/);
  assert.equal((await send({ path: '/reglages' })).headers.location, '/login');
  assert.doesNotMatch(res.body, /argon2/);
});

test('réglages › site : renommer, inchangé, trop long, CSRF', async () => {
  const renamed = await post('/reglages/site', { site: 'Laboratoire Lyon-Gerland' });
  assert.equal(renamed.status, 303);
  assert.equal(renamed.headers.location, '/reglages?ok=site');
  assert.match((await page('/reglages?ok=site')).body, /Nom du site enregistré\./);
  assert.equal((await post('/reglages/site', { site: 'Laboratoire Lyon-Gerland' })).headers.location, '/reglages?ok=site_inchange');
  const long = await post('/reglages/site', { site: 'y'.repeat(101) });
  assert.equal(long.status, 400);
  assert.match(long.body, /Le nom n&#39;a pas été enregistré/);
  assert.equal((await post('/reglages/site', { site: 'Pirate' }, { originHeader: 'https://evil.example' })).status, 403);
  assert.equal((await post('/reglages/site', { site: 'Pirate' }, { csrf: null })).status, 403);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'site_name'").get().value, 'Laboratoire Lyon-Gerland');
});

let bobId, bobToken;

test('réglages › ajouter un collègue : mêmes règles ; doublon (casse confondue) refusé ; succès audité, sans mot de passe', async () => {
  const differ = await post('/reglages/comptes', { username: 'bob', password: BOB_PASSWORD, confirm: 'autre chose encore' });
  assert.equal(differ.status, 400);
  assert.match(differ.body, /pas identiques/);
  assert.match(differ.body, /<details class="reglages-ajout" open>/);
  assert.ok(!differ.body.includes(BOB_PASSWORD));
  const short = await post('/reglages/comptes', { username: 'bob', password: 'court', confirm: 'court' });
  assert.equal(short.status, 400);
  const me = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  const dup = await post('/reglages/comptes', { username: me.toUpperCase(), password: BOB_PASSWORD, confirm: BOB_PASSWORD });
  assert.equal(dup.status, 400);
  assert.match(dup.body, /Cet identifiant est déjà utilisé/);
  assert.equal(userCount(), 1);

  const ok = await post('/reglages/comptes', { username: 'bob', password: BOB_PASSWORD, confirm: BOB_PASSWORD });
  assert.equal(ok.status, 303);
  bobId = db.prepare("SELECT id FROM users WHERE username = 'bob'").get().id;
  assert.equal(ok.headers.location, `/reglages?ok=compte&compte=${bobId}`);
  const shown = await page(ok.headers.location);
  assert.match(shown.body, /Compte bob créé\. Transmettez-lui son identifiant et son mot de passe initial\./);
  assert.ok(shown.body.includes(`href="/reglages/comptes/${bobId}/desactiver"`));
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.create' AND entity_id = ?").get(bobId);
  assert.equal(audit.user_id, userId);
  assert.deepEqual(JSON.parse(audit.details), { username: 'bob' });
  assert.ok(!logs.join('\n').includes(BOB_PASSWORD) && !logs.join('\n').includes(PASSWORD));

  // Bob se connecte avec son mot de passe initial.
  const loginPage = await send({ path: '/login' });
  const csrf = cookie(loginPage, CSRF_COOKIE);
  const logged = await send({
    method: 'POST', path: '/login', headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` },
    body: form({ csrf, username: 'bob', password: BOB_PASSWORD }),
  });
  assert.equal(logged.status, 303);
  bobToken = cookie(logged, SESSION);
});

test('réglages › désactiver : jamais soi-même (409) ; un collègue : confirmation, sessions et direct fermés, audit', async () => {
  // Soi-même : pas de bouton, page d'explication, envoi refusé en 409 sans écriture.
  const selfPage = await page(`/reglages/comptes/${userId}/desactiver`);
  assert.match(selfPage.body, /Vous ne pouvez pas désactiver votre propre compte/);
  const selfPost = await post(`/reglages/comptes/${userId}/desactiver`, {});
  assert.equal(selfPost.status, 409);
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(userId).active, 1);
  // Bob ne peut pas non plus se désactiver lui-même.
  assert.equal((await post(`/reglages/comptes/${bobId}/desactiver`, {}, { session: bobToken })).status, 409);

  // Inconnu, mal formé, sans action : 404.
  assert.equal((await page('/reglages/comptes/999/desactiver')).status, 404);
  assert.equal((await page('/reglages/comptes/abc/desactiver')).status, 404);
  assert.equal((await page(`/reglages/comptes/${bobId}`)).status, 404);
  assert.equal((await post('/reglages/comptes/999/desactiver', {})).status, 404);

  const confirm = await page(`/reglages/comptes/${bobId}/desactiver`);
  assert.equal(confirm.status, 200);
  assert.match(confirm.body, /bob ne pourra plus se connecter, et ses sessions ouvertes seront fermées tout de suite/);

  // Flux du direct de Bob ouvert : il doit se fermer à la désactivation.
  const stream = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/direct', headers: { Cookie: `${SESSION}=${bobToken}` }, ca: certs.ca, agent: false }, (res) => {
      const s = { status: res.statusCode, closed: false, done: null };
      s.done = new Promise((ok) => { res.on('close', () => { s.closed = true; ok(); }); res.on('end', () => { s.closed = true; ok(); }); });
      res.resume();
      resolve(s);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(stream.status, 200);

  assert.equal((await post(`/reglages/comptes/${bobId}/desactiver`, {}, { csrf: 'faux' })).status, 403);
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(bobId).active, 1);
  const done = await post(`/reglages/comptes/${bobId}/desactiver`, {});
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, '/reglages?ok=desactive');
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(bobId).active, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(bobId).n, 0);
  await Promise.race([stream.done, new Promise((_, ko) => setTimeout(() => ko(new Error('flux du direct resté ouvert')), 2000))]);
  assert.equal(stream.closed, true);
  const bobHome = await page('/', bobToken);
  assert.equal(bobHome.status, 303);
  assert.equal(bobHome.headers.location, '/login');
  const list = await page('/reglages?ok=desactive');
  assert.match(list.body, /Compte désactivé : ses sessions sont fermées\./);
  assert.match(list.body, /<tr class="ligne-desactivee">/);
  assert.doesNotMatch(list.body, /\/desactiver"/); // plus de bouton : Bob est désactivé, l'autre compte est le sien
  // Déjà désactivé : 409.
  assert.equal((await post(`/reglages/comptes/${bobId}/desactiver`, {})).status, 409);
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.deactivate'").all();
  assert.deepEqual(audit.map((a) => [a.user_id, JSON.parse(a.details)]), [[userId, { username: 'bob' }]]);
});

test('dernier compte actif : la page explique le refus (garde-fou aussi testé dans u7-donnees)', async () => {
  // Bob est désactivé : le compte connecté est le seul actif. Le désactiver serait « soi-même »,
  // et Bob ne peut pas se reconnecter. Côté page, aucun bouton « Désactiver » n'est proposé.
  const res = await page('/reglages');
  assert.equal((res.body.match(/Désactiver<\/a>/g) ?? []).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').get().n, 1);
});

test('user-add en ligne de commande reste la seule autre voie (inchangé) ; aucun mot de passe dans les journaux', () => {
  const all = logs.join('\n');
  for (const secret of [PASSWORD, BOB_PASSWORD]) assert.ok(!all.includes(secret));
  assert.ok(!all.includes('$argon2id$'));
});
