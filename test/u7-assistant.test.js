// Étape U7 contre un vrai serveur HTTPS : assistant de premier lancement (redirection sans
// compte, refus hors du PC local, code d'installation, CSRF et Origin, règles du mot de passe,
// création atomique du premier compte, parcours complet sans script, appairage direct d'un
// lecteur), nom du site affiché et échappé, accueil après l'assistant, Réglages (renommer le site,
// ajouter un collègue, réinitialiser son mot de passe, désactiver, garde-fous), Mon compte
// (changer son mot de passe, mot de passe temporaire à changer), POST /api/frames inchangé.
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
const NEW_PASSWORD = 'Ma nouvelle phrase de passe';
const BOB_PASSWORD = 'Mot de passe temporaire de Bob';
const BOB_OWN = 'La phrase secrète de Bob';
const BOB_RESET = 'Encore un temporaire pour Bob';
const CODE = 'K7QM-3ZTX-8HDA';
const CSRF_COOKIE = '__Host-mt_login_csrf';
const SESSION = '__Host-mt_session';
let dir, db, server, port, certs, origin, token, userId, codeUsed = 0;
const logs = [];

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-u7-'));
  certs = makeTestCerts(dir);
  db = openDb(join(dir, 'test.db'));
  // Un lecteur sans poste (pour vérifier que les trames passent pendant l'assistant) ; AUCUN compte.
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at) VALUES (1, NULL, ?, ?)').run(READER_KEY, NOW);
  server = createFrameServer(db, {
    tls: { cert: certs.cert, key: certs.key }, log: (l) => logs.push(l), loginFailureDelayMs: 0, setupCode: CODE, onFirstAccount: () => { codeUsed += 1; },
  });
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

/** GET /bienvenue?code=… : jeton de double soumission (cookie = champ caché). */
async function welcomeCsrf() {
  const res = await send({ path: `/bienvenue?code=${CODE}` });
  assert.equal(res.status, 200, res.body);
  const value = cookie(res, CSRF_COOKIE);
  assert.equal(hiddenCsrf(res.body), value);
  return value;
}

/** POST /bienvenue avec un jeton et le code valides, sauf surcharge. */
async function postWelcome(fields, { csrf, headers, code = CODE } = {}) {
  const value = csrf ?? await welcomeCsrf();
  return send({
    method: 'POST', path: '/bienvenue',
    headers: headers ?? { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${value}` },
    body: form({ csrf: value, ...(code === null ? {} : { code }), ...fields }),
  });
}

const page = (path, session = token) => send({ path, headers: { Cookie: `${SESSION}=${session}` } });
function post(path, fields, { session = token, csrf = csrfTokenFor(session), originHeader = origin } = {}) {
  const headers = { ...FORM_TYPE, Cookie: `${SESSION}=${session}` };
  if (originHeader !== null) headers.Origin = originHeader;
  return send({ method: 'POST', path, headers, body: form(csrf === null ? fields : { csrf, ...fields }) });
}

/** Connexion par le formulaire ; renvoie la réponse. */
async function login(username, password) {
  const loginPage = await send({ path: '/login' });
  const csrf = cookie(loginPage, CSRF_COOKIE);
  return send({
    method: 'POST', path: '/login', headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` },
    body: form({ csrf, username, password }),
  });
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
  for (const path of ['/', '/login', '/inventaire', '/stations/1', '/reglages', '/mon-compte', '/bienvenue/site', '/inconnu', '/items/1/edit']) {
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

test('code d\'installation : sans code, page qui explique où le trouver (sans formulaire de compte ni jeton) ; code faux → 403', async () => {
  const none = await send({ path: '/bienvenue' });
  assert.equal(none.status, 200);
  assert.match(none.body, /Ouvrez MetroTrack depuis son icône/);
  assert.match(none.body, /code-installation\.txt/);
  assert.doesNotMatch(none.body, /name="password"/);
  assert.doesNotMatch(none.body, new RegExp(CODE));
  assert.equal(cookie(none, CSRF_COOKIE), null);
  const wrong = await send({ path: '/bienvenue?code=K7QM-3ZTX-8HDB' });
  assert.equal(wrong.status, 403);
  assert.match(wrong.body, /Ce code ne correspond pas/);
  assert.doesNotMatch(wrong.body, new RegExp(CODE));
  // Saisie tolérante : minuscules, sans tirets.
  const typed = await send({ path: `/bienvenue?code=${CODE.toLowerCase().replaceAll('-', '')}` });
  assert.equal(typed.status, 200);
  assert.match(typed.body, /name="password"/);
  assert.equal(userCount(), 0);
});

test('GET /bienvenue?code= depuis ce PC : étape 1 sur 5, jeton de double soumission, code en champ caché, contrôles de saisie', async () => {
  const res = await send({ path: `/bienvenue?code=${CODE}` });
  assert.equal(res.status, 200);
  assert.match(res.body, /Étape 1 sur 5/);
  assert.match(res.body, /<li class="assistant-pas assistant-pas--courant" aria-current="step">/);
  assert.match(res.body, /On va préparer MetroTrack en quelques minutes/);
  assert.match(res.body, /depuis Réglages \(menu de votre compte, en haut à droite\)/);
  assert.ok(res.body.includes(`<input type="hidden" name="code" value="${CODE}">`));
  assert.ok(res.body.includes('<script src="/static/app.js" defer></script>'));
  assert.ok(res.body.includes('pattern="[A-Za-z0-9._\\-]{1,64}"'));
  assert.ok(res.body.includes('data-verifier-identifiant="compte-identifiant-verif"'));
  assert.ok(res.body.includes('data-identifiant="compte-identifiant"'));
  const line = res.headers['set-cookie'].find((c) => c.startsWith(`${CSRF_COOKIE}=`));
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict', 'Max-Age=600']) assert.ok(line.includes(attr), attr);
  assert.ok(res.body.includes('type="password" minlength="12" autocomplete="new-password"'));
  assert.doesNotMatch(res.body, /name="password"[^>]* value=/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['content-security-policy'], "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
});

test('hors du PC local (vraie connexion par l\'adresse du réseau local) : 404 « pas encore configuré », même avec le code ; seuls les envois sont journalisés', async (t) => {
  const lan = lanAddress();
  if (lan === null) return t.skip('aucune adresse IPv4 de réseau local sur cette machine');
  const remote = createFrameServer(db, { tls: { cert: certs.cert, key: certs.key }, log: (l) => logs.push(l), loginFailureDelayMs: 0, setupCode: CODE });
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
    const before = logs.length;
    const res = await send({ path: `/bienvenue?code=${CODE}`, host: lan, toPort });
    assert.equal(res.status, 404);
    assert.match(res.body, /MetroTrack n'est pas encore configuré/);
    assert.match(res.body, /ouvrez-le depuis son icône sur le bureau/);
    assert.ok(res.body.includes('<a class="bouton" href="/">Réessayer</a>'));
    assert.equal(cookie(res, CSRF_COOKIE), null); // aucun jeton distribué
    assert.doesNotMatch(res.body, /<form/);
    assert.equal(logs.length, before, 'une page consultée n\'est pas journalisée');
    const home = await send({ path: '/', host: lan, toPort });
    assert.equal(home.status, 303);
    assert.equal(home.headers.location, '/bienvenue');
    // Envoi forgé (jeton cohérent, Origin correcte, bon code) : 404 avant toute lecture, rien n'est créé.
    const csrf = 'A'.repeat(43);
    const posted = await send({
      method: 'POST', path: '/bienvenue', host: lan, toPort,
      headers: { ...FORM_TYPE, Origin: remoteOrigin, Host: `${lan}:${toPort}`, Cookie: `${CSRF_COOKIE}=${csrf}` },
      body: form({ csrf, code: CODE, username: 'intrus', password: PASSWORD, confirm: PASSWORD }),
    });
    assert.equal(posted.status, 404);
    assert.equal(userCount(), 0);
    assert.ok(logs.some((l) => l.includes(`assistant de premier lancement : envoi refusé depuis ${lan}`)));
  } finally {
    remote.closeAllConnections();
    remote.close();
  }
});

test('CSRF et code : sans Origin, Origin étrangère, cookie absent ou différent, champ absent, code absent ou faux → 403 ; jeton expiré → réaffiché ; aucun compte', async () => {
  const csrf = await welcomeCsrf();
  const fields = { code: CODE, username: 'claire', password: PASSWORD, confirm: PASSWORD };
  const cases = [
    { headers: { ...FORM_TYPE, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: 'https://evil.example', Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: `http://127.0.0.1:${port}`, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${'B'.repeat(43)}` }, body: form({ csrf, ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin }, body: form({ csrf: 'court', ...fields }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields, code: '' }) },
    { headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${csrf}` }, body: form({ csrf, ...fields, code: 'K7QM-3ZTX-8HDB' }) },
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

test('création atomique : cinq envois simultanés → un seul compte, une seule session ; code oublié ensuite', async () => {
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
  const [user] = db.prepare('SELECT id, username, password_hash, must_change_password FROM users').all();
  assert.equal(user.username, names[results.indexOf(winners[0])]);
  assert.equal(user.must_change_password, 0);
  assert.match(user.password_hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  token = cookie(winners[0], SESSION);
  userId = user.id;
  // Code d'installation : oublié en mémoire, rappel (suppression du fichier) appelé une fois.
  assert.equal(server.setupCode, null);
  assert.equal(codeUsed, 1);
  const sessionLine = winners[0].headers['set-cookie'].find((c) => c.startsWith(`${SESSION}=`));
  for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Strict']) assert.ok(sessionLine.includes(attr), attr);
  assert.ok(winners[0].headers['set-cookie'].some((c) => c.startsWith(`${CSRF_COOKIE}=;`) && c.includes('Max-Age=0')));
  const audit = db.prepare("SELECT details FROM audit_log WHERE action = 'user.create'").all();
  assert.equal(audit.length, 1);
  assert.ok(!audit[0].details.includes('argon2') && !audit[0].details.includes(PASSWORD));
  assert.ok(logs.some((l) => l.startsWith(`premier compte créé par l'assistant : ${user.username}, depuis `)));
  assert.ok(!logs.join('\n').includes(CODE), 'le code n\'est jamais journalisé par l\'interface');
  const info = await send({ path: '/login?info=compte' });
  assert.match(info.body, /MetroTrack est déjà configuré : connectez-vous avec le compte créé/);
});

test('un compte existe : /bienvenue n\'existe plus (404, GET comme POST, même avec l\'ancien code), même depuis ce PC', async () => {
  const res = await send({ path: `/bienvenue?code=${CODE}` });
  assert.equal(res.status, 404);
  assert.match(res.body, /Page introuvable/);
  const posted = await send({
    method: 'POST', path: '/bienvenue', headers: { ...FORM_TYPE, Origin: origin, Cookie: `${CSRF_COOKIE}=${'C'.repeat(43)}` },
    body: form({ csrf: 'C'.repeat(43), code: CODE, username: 'second', password: PASSWORD, confirm: PASSWORD }),
  });
  assert.equal(posted.status, 404);
  assert.equal(userCount(), 1);
  assert.equal((await page('/')).status, 200);
});

// ---------------------------------------------------------------- étapes 2 à 5 (sans script)

test('étape 2 : nom du site enregistré (nettoyé, audité), refusé s\'il est trop long ; reconnexion → reprise de l\'assistant', async () => {
  const username = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  // Reconnexion avant toute étape : retour à l'étape du site.
  assert.equal((await login(username, PASSWORD)).headers.location, '/bienvenue/site');
  const step = await page('/bienvenue/site?ok=compte');
  assert.equal(step.status, 200);
  assert.match(step.body, /Étape 2 sur 5/);
  assert.match(step.body, /Compte créé : vous êtes connecté\./);
  assert.equal((await send({ path: '/bienvenue/site' })).headers.location, '/login');
  const long = await post('/bienvenue/site', { site: 'x'.repeat(101) });
  assert.equal(long.status, 400);
  assert.match(long.body, /100 caractères \(101 saisis\)/);
  assert.equal((await post('/bienvenue/site', { site: 'Pirate' }, { csrf: 'faux' })).status, 403);
  const ok = await post('/bienvenue/site', { site: '  Labo <Lyon> & "Gerland"  ' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/bienvenue/postes');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'site_name'").get().value, 'Labo <Lyon> & "Gerland"');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.update'").get().n, 1);
  // Site donné, aucun poste : la reconnexion reprend à l'étape des postes.
  assert.equal((await login(username, PASSWORD)).headers.location, '/bienvenue/postes');
});

test('nom du site affiché et échappé : barre de chaque page et salutation de l\'accueil', async () => {
  const escaped = 'Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;';
  for (const path of ['/', '/inventaire', '/stations']) {
    const res = await page(path);
    assert.ok(res.body.includes(`<p class="barre-site" title="${escaped}"><span class="visuellement-cache">Site : </span>${escaped}</p>`), path);
    assert.ok(!res.body.includes('<Lyon>'), path);
  }
  const home = await page('/');
  assert.match(home.body, new RegExp(`class="heros-surtitre">(Bonjour [A-Z][a-z]+ · )?${escaped} · [a-z]+ \\d+ [a-zéû]+</p>`));
});

test('étape 3 : au moins un poste ; « Ajouter des lignes » sans écriture ; doublons refusés sans rien créer ; plafond ; ordre de saisie gardé', async () => {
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
  assert.deepEqual(stations(), []);

  const tooMany = await post('/bienvenue/postes', { poste: Array.from({ length: 31 }, (_, i) => `P${i}`) });
  assert.equal(tooMany.status, 400);
  assert.deepEqual(stations(), []);

  const ok = await post('/bienvenue/postes', { poste: ['Réception', '  Banc d\'essais ', 'Atelier', ''], action: 'continuer' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/bienvenue/lecteurs');
  assert.deepEqual(stations(), ['Réception', 'Banc d\'essais', 'Atelier']);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'station.create'").get().n, 3);

  // Retour à l'étape : postes déjà créés dans l'ordre de saisie, placeholder neutre.
  const back = await page('/bienvenue/postes');
  assert.match(back.body, /Déjà créés/);
  assert.ok(back.body.indexOf('Réception</li>') < back.body.indexOf('Banc d&#39;essais</li>'));
  assert.ok(back.body.indexOf('Banc d&#39;essais</li>') < back.body.indexOf('Atelier</li>'));
  assert.match(back.body, /placeholder="Nom du poste"/);
  assert.equal((await post('/bienvenue/postes', { poste: ['', '', ''], action: 'continuer' })).status, 303);
  assert.equal((await post('/bienvenue/postes', { poste: ['banc d\'essais'], action: 'continuer' })).status, 400);
  assert.equal(stations().length, 3);
});

test('étape 5 sans lecteur actif rattaché : « Il reste à appairer un lecteur » et lien vers l\'étape 4', async () => {
  // Le lecteur 1 (sans poste) est désactivé : aucun lecteur actif.
  db.prepare('UPDATE readers SET active = 0 WHERE id = 1').run();
  const step = await page('/bienvenue/pret');
  assert.match(step.body, /Il reste à appairer un lecteur, puis à scanner un objet/);
  assert.ok(step.body.includes('<a href="/bienvenue/lecteurs">Appairer un lecteur</a>'));
  assert.ok(step.body.includes('<dt>Lecteurs</dt><dd><span class="texte-doux">aucun pour l\'instant</span></dd>'));
});

test('étape 4 : « Appairer un lecteur » envoie directement (poste connu, nom facultatif) → page de clé dans l\'assistant', async () => {
  const ids = db.prepare('SELECT id FROM stations ORDER BY id').all().map((r) => r.id);
  const step = await page('/bienvenue/lecteurs');
  assert.match(step.body, /Étape 4 sur 5/);
  for (const id of ids) assert.ok(step.body.includes(`<input type="hidden" name="station" value="${id}">`), String(id));
  assert.ok(step.body.indexOf('Réception') < step.body.indexOf('Banc d&#39;essais'), 'ordre de saisie');
  assert.ok(!step.body.includes('Pas de poste pour l'), 'pas de « Pas de poste pour l\'instant »');
  assert.ok(step.body.includes('<a class="bouton bouton-secondaire" href="/bienvenue/pret">Passer cette étape</a>'));

  assert.equal((await post('/bienvenue/lecteurs', { station: '999', name: '' })).status, 400);
  assert.equal((await post('/bienvenue/lecteurs', { station: 'abc', name: '' })).status, 400);
  const longName = await post('/bienvenue/lecteurs', { station: String(ids[0]), name: 'n'.repeat(101) });
  assert.equal(longName.status, 400);
  assert.match(longName.body, /Le lecteur n&#39;a pas été créé/);
  assert.equal((await post('/bienvenue/lecteurs', { station: String(ids[0]) }, { csrf: 'faux' })).status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM readers').get().n, 1);

  const created = await post('/bienvenue/lecteurs', { station: String(ids[0]), name: '' });
  assert.equal(created.status, 200);
  assert.match(created.body, /Étape 4 sur 5/);
  assert.match(created.body, /<pre class="cle">[0-9a-f]{64}<\/pre>/);
  assert.equal(created.headers['cache-control'], 'no-store');
  assert.ok(created.body.includes('<a class="bouton" href="/bienvenue/lecteurs">Continuer l\'installation</a>'));
  assert.ok(created.body.includes('data-assistant="1"'));
  assert.match(created.body, /<span hidden id="direct-depuis" data-depuis="\d+"><\/span>/);
  assert.match(created.body, /Lecteur créé : Lecteur · Réception \(n° 2\)\./);
  assert.ok(!logs.join('\n').match(/[0-9a-f]{64}/), 'jamais la clé dans le journal');

  const after = await page('/bienvenue/lecteurs');
  assert.match(after.body, /Lecteur · Réception \(n° 2\) · <span class="texte-doux">en attente du premier scan<\/span>/);
  assert.ok(after.body.includes('<a class="bouton" href="/bienvenue/pret">Continuer</a>'));
  assert.ok(after.body.includes('Appairer un autre lecteur'));
  // L'ancien chemin (formulaire de lecteur ordinaire) garde son comportement habituel.
  const plain = await post('/readers/new', { name: 'Boîtier 2', station: String(ids[1]) });
  assert.ok(!plain.body.includes('Continuer l\'installation'));
});

test('étape 5 : récapitulatif puis l\'accueil, qui titre « Dernière étape » sans répéter la puce dans « À traiter »', async () => {
  const step = await page('/bienvenue/pret');
  assert.match(step.body, /Étape 5 sur 5/);
  const username = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  assert.ok(step.body.includes(`<dt>Compte</dt><dd>${username}</dd>`));
  assert.ok(step.body.includes('<dt>Site</dt><dd>Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;</dd>'));
  assert.ok(step.body.includes('<dt>Postes</dt><dd>3 postes</dd>'));
  assert.ok(step.body.includes('<dt>Lecteurs</dt><dd>2 lecteurs</dd>'));
  assert.match(step.body, /Scannez votre premier objet au poste de votre choix/);
  assert.ok(step.body.includes('<a class="bouton" href="/">Aller à l\'accueil</a>'));
  const home = await page('/');
  assert.ok(home.body.includes('<h1 id="titre-demarrage">Dernière étape&nbsp;: scannez un premier objet</h1>'));
  assert.equal((home.body.match(/<li class="etape/g) ?? []).length, 1);
  // Une puce inconnue a été scannée (tout premier test) : un seul « Créer sa fiche », pas d'« À traiter ».
  assert.equal(home.body.split('href="/chips/DEADBEEF/new"').length - 1, 1);
  assert.ok(!home.body.includes('id="a-traiter"'));
  // Assistant fini (des postes existent) : la reconnexion mène à l'accueil.
  assert.equal((await login(username, PASSWORD)).headers.location, '/');
});

// ---------------------------------------------------------------- mon compte

test('mon compte : menu de la pastille ; mot de passe actuel exigé ; nouveau différent ; succès → autres sessions fermées', async () => {
  const username = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  const home = await page('/');
  assert.ok(home.body.includes('<a class="menu-item compte-reglages" href="/mon-compte">'));
  const res = await page('/mon-compte');
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('<a class="menu-item compte-reglages" href="/mon-compte" aria-current="page">'));
  assert.match(res.body, /Changer mon mot de passe/);
  const other = cookie(await login(username, PASSWORD), SESSION);
  assert.ok(other);
  const wrong = await post('/mon-compte', { current: 'pas le bon du tout', password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body, /Ce n&#39;est pas votre mot de passe actuel/);
  const same = await post('/mon-compte', { current: PASSWORD, password: PASSWORD, confirm: PASSWORD });
  assert.equal(same.status, 400);
  assert.match(same.body, /différent de l&#39;actuel/);
  const differ = await post('/mon-compte', { current: PASSWORD, password: NEW_PASSWORD, confirm: 'autre chose ici' });
  assert.equal(differ.status, 400);
  assert.equal((await post('/mon-compte', { current: PASSWORD, password: NEW_PASSWORD, confirm: NEW_PASSWORD }, { csrf: 'faux' })).status, 403);
  const ok = await post('/mon-compte', { current: PASSWORD, password: NEW_PASSWORD, confirm: NEW_PASSWORD });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, '/mon-compte?ok=mot_de_passe');
  assert.match((await page(ok.headers.location)).body, /Mot de passe changé\. Vos autres connexions ont été fermées\./);
  const closed = await page('/', other);
  assert.equal(closed.status, 303, 'l\'autre session est fermée');
  assert.equal(closed.headers.location, '/login');
  assert.equal((await page('/')).status, 200, 'la session en cours est gardée');
  assert.equal((await login(username, PASSWORD)).status, 401);
  assert.equal((await login(username, NEW_PASSWORD)).status, 303);
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.password_change'").all();
  assert.deepEqual(audit.map((a) => [a.user_id, JSON.parse(a.details)]), [[userId, { username }]]);
});

// ---------------------------------------------------------------- réglages

test('réglages : page avec Site et Comptes ; pas d\'action sur soi', async () => {
  const res = await page('/reglages');
  assert.equal(res.status, 200);
  assert.ok(res.body.includes('<a class="menu-item compte-reglages" href="/reglages" aria-current="page">'));
  assert.match(res.body, /<h2 id="titre-site" class="carte-titre">Site<\/h2>/);
  assert.match(res.body, /<h2 id="titre-comptes" class="carte-titre">Comptes<\/h2>/);
  assert.ok(res.body.includes('value="Labo &lt;Lyon&gt; &amp; &quot;Gerland&quot;"'));
  assert.match(res.body, /<span class="compte-vous">vous<\/span>/);
  assert.match(res.body, /<time datetime="[^"]+">/);
  assert.doesNotMatch(res.body, /\/desactiver"|\/mot-de-passe"/);
  assert.equal((await send({ path: '/reglages' })).headers.location, '/login');
  assert.doesNotMatch(res.body, /argon2|sessions|journaux/);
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

test('réglages › ajouter un collègue : mêmes règles ; doublon refusé ; mot de passe temporaire ; audit sans secret', async () => {
  const differ = await post('/reglages/comptes', { username: 'bob', password: BOB_PASSWORD, confirm: 'autre chose encore' });
  assert.equal(differ.status, 400);
  assert.match(differ.body, /pas identiques/);
  assert.match(differ.body, /<details class="reglages-ajout" open>/);
  assert.ok(!differ.body.includes(BOB_PASSWORD));
  assert.equal((await post('/reglages/comptes', { username: 'bob', password: 'court', confirm: 'court' })).status, 400);
  const me = db.prepare('SELECT username FROM users WHERE id = ?').get(userId).username;
  const dup = await post('/reglages/comptes', { username: me.toUpperCase(), password: BOB_PASSWORD, confirm: BOB_PASSWORD });
  assert.equal(dup.status, 400);
  assert.match(dup.body, /Cet identifiant est déjà utilisé/);
  assert.equal(userCount(), 1);

  const ok = await post('/reglages/comptes', { username: 'bob', password: BOB_PASSWORD, confirm: BOB_PASSWORD });
  assert.equal(ok.status, 303);
  bobId = db.prepare("SELECT id FROM users WHERE username = 'bob'").get().id;
  assert.equal(ok.headers.location, `/reglages?ok=compte&compte=${bobId}`);
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(bobId).must_change_password, 1);
  const shown = await page(ok.headers.location);
  assert.match(shown.body, /Compte bob créé\. Transmettez-lui son identifiant et son mot de passe temporaire : il le changera à sa première connexion\./);
  assert.match(shown.body, /<span class="compte-temporaire">mot de passe temporaire<\/span>/);
  assert.ok(shown.body.includes(`href="/reglages/comptes/${bobId}/desactiver">Désactiver<span class="visuellement-cache"> le compte bob</span></a>`));
  assert.ok(shown.body.includes(`href="/reglages/comptes/${bobId}/mot-de-passe">Réinitialiser le mot de passe<span class="visuellement-cache"> de bob</span></a>`));
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.create' AND entity_id = ?").get(bobId);
  assert.equal(audit.user_id, userId);
  assert.deepEqual(JSON.parse(audit.details), { username: 'bob' });
});

test('mot de passe temporaire : à la connexion, seule « Mon compte » répond (pages → redirection, API → 403) jusqu\'au changement', async () => {
  const logged = await login('bob', BOB_PASSWORD);
  assert.equal(logged.status, 303);
  bobToken = cookie(logged, SESSION);
  for (const path of ['/', '/inventaire', '/reglages', '/stations', '/bienvenue/lecteurs']) {
    const res = await page(path, bobToken);
    assert.equal(res.status, 303, path);
    assert.equal(res.headers.location, '/mon-compte', path);
  }
  const forcedPost = await post('/reglages/site', { site: 'Bob était là' }, { session: bobToken });
  assert.equal(forcedPost.status, 303);
  assert.equal(forcedPost.headers.location, '/mon-compte');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'site_name'").get().value, 'Laboratoire Lyon-Gerland');
  const api = await send({ path: '/api/recherche?q=x', headers: { Cookie: `${SESSION}=${bobToken}` } });
  assert.equal(api.status, 403);
  assert.deepEqual(JSON.parse(api.body), { erreur: 'mot_de_passe' });
  assert.equal((await send({ path: '/api/direct', headers: { Cookie: `${SESSION}=${bobToken}` } })).status, 403);
  const forced = await page('/mon-compte', bobToken);
  assert.equal(forced.status, 200);
  assert.match(forced.body, /Choisissez votre mot de passe/);
  assert.match(forced.body, /Mot de passe temporaire/);
  assert.ok(forced.body.includes('action="/logout"'));
  assert.doesNotMatch(forced.body, /class="nav"/);
  assert.equal((await post('/mon-compte', { current: BOB_PASSWORD, password: BOB_PASSWORD, confirm: BOB_PASSWORD }, { session: bobToken })).status, 400);
  const changed = await post('/mon-compte', { current: BOB_PASSWORD, password: BOB_OWN, confirm: BOB_OWN }, { session: bobToken });
  assert.equal(changed.status, 303);
  assert.equal((await page('/', bobToken)).status, 200, 'accès rétabli');
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(bobId).must_change_password, 0);
  // La déconnexion reste possible pendant le mot de passe temporaire (vérifiée sans session : 403 seulement si jeton faux).
  assert.ok(!logs.join('\n').includes(BOB_OWN) && !logs.join('\n').includes(BOB_PASSWORD));
});

test('réglages › réinitialiser le mot de passe d\'un collègue : temporaire, sessions fermées, à changer ensuite ; jamais pour soi', async () => {
  const selfPage = await page(`/reglages/comptes/${userId}/mot-de-passe`);
  assert.match(selfPage.body, /Pour changer votre propre mot de passe, passez par « Mon compte »/);
  assert.equal((await post(`/reglages/comptes/${userId}/mot-de-passe`, { password: BOB_RESET, confirm: BOB_RESET })).status, 409);
  assert.equal((await page('/reglages/comptes/999/mot-de-passe')).status, 404);
  const form1 = await page(`/reglages/comptes/${bobId}/mot-de-passe`);
  assert.equal(form1.status, 200);
  assert.match(form1.body, /Réinitialiser le mot de passe de bob/);
  assert.match(form1.body, /bob sera déconnecté tout de suite, sur tous les postes/);
  assert.equal((await post(`/reglages/comptes/${bobId}/mot-de-passe`, { password: 'court', confirm: 'court' })).status, 400);
  assert.equal((await post(`/reglages/comptes/${bobId}/mot-de-passe`, { password: BOB_RESET, confirm: BOB_RESET }, { csrf: 'faux' })).status, 403);
  const done = await post(`/reglages/comptes/${bobId}/mot-de-passe`, { password: BOB_RESET, confirm: BOB_RESET });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, `/reglages?ok=reinitialise&compte=${bobId}`);
  assert.match((await page(done.headers.location)).body, /Mot de passe de bob réinitialisé/);
  assert.equal((await page('/', bobToken)).status, 303, 'session de bob fermée');
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(bobId).must_change_password, 1);
  assert.equal((await login('bob', BOB_OWN)).status, 401);
  bobToken = cookie(await login('bob', BOB_RESET), SESSION);
  assert.equal((await page('/', bobToken)).headers.location, '/mon-compte');
  assert.equal((await post('/mon-compte', { current: BOB_RESET, password: BOB_OWN, confirm: BOB_OWN }, { session: bobToken })).status, 303);
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.password_reset'").all();
  assert.deepEqual(audit.map((a) => [a.user_id, JSON.parse(a.details)]), [[userId, { username: 'bob' }]]);
  assert.ok(!logs.join('\n').includes(BOB_RESET));
});

test('réglages › désactiver : jamais soi-même (409) ; un collègue : confirmation, déconnexion partout, direct fermé, audit', async () => {
  const selfPage = await page(`/reglages/comptes/${userId}/desactiver`);
  assert.match(selfPage.body, /Vous ne pouvez pas désactiver votre propre compte/);
  assert.equal((await post(`/reglages/comptes/${userId}/desactiver`, {})).status, 409);
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(userId).active, 1);
  assert.equal((await post(`/reglages/comptes/${bobId}/desactiver`, {}, { session: bobToken })).status, 409);
  assert.equal((await page('/reglages/comptes/999/desactiver')).status, 404);
  assert.equal((await page('/reglages/comptes/abc/desactiver')).status, 404);
  assert.equal((await page(`/reglages/comptes/${bobId}`)).status, 404);
  assert.equal((await post('/reglages/comptes/999/desactiver', {})).status, 404);

  const confirm = await page(`/reglages/comptes/${bobId}/desactiver`);
  assert.equal(confirm.status, 200);
  assert.match(confirm.body, /bob sera déconnecté tout de suite, sur tous les postes ; ce qu'il a fait reste dans l'historique\. Ce choix est définitif\./);
  assert.doesNotMatch(confirm.body, /sessions|journaux/);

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
  const done = await post(`/reglages/comptes/${bobId}/desactiver`, {});
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, '/reglages?ok=desactive');
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(bobId).active, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(bobId).n, 0);
  await Promise.race([stream.done, new Promise((_, ko) => setTimeout(() => ko(new Error('flux du direct resté ouvert')), 2000))]);
  const bobHome = await page('/', bobToken);
  assert.equal(bobHome.status, 303);
  const list = await page('/reglages?ok=desactive');
  assert.match(list.body, /Compte désactivé : il est déconnecté de tous les postes\./);
  assert.match(list.body, /<tr class="ligne-desactivee">/);
  assert.doesNotMatch(list.body, /\/desactiver"|\/mot-de-passe"/);
  assert.equal((await post(`/reglages/comptes/${bobId}/desactiver`, {})).status, 409);
  assert.equal((await page(`/reglages/comptes/${bobId}/mot-de-passe`)).status, 200); // page d'explication
  assert.equal((await post(`/reglages/comptes/${bobId}/mot-de-passe`, { password: BOB_RESET, confirm: BOB_RESET })).status, 409);
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.deactivate'").all();
  assert.deepEqual(audit.map((a) => [a.user_id, JSON.parse(a.details)]), [[userId, { username: 'bob' }]]);
});

test('aucun mot de passe ni empreinte ni code dans les journaux', () => {
  const all = logs.join('\n');
  for (const secret of [PASSWORD, NEW_PASSWORD, BOB_PASSWORD, BOB_OWN, BOB_RESET, CODE]) assert.ok(!all.includes(secret), secret);
  assert.ok(!all.includes('$argon2id$'));
});
