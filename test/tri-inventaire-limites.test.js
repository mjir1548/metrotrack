// Cas limites de la page Inventaire (tri, filtres) et du masquage des numéros de puce (UID),
// contre un vrai serveur HTTPS en processus :
//   - formulaire envoyé sans JavaScript (bouton « Filtrer ») : champs vides ignorés, tri gardé ;
//   - objet localisé par un lecteur non affecté : exclu des filtres de poste et de « jamais » ;
//   - nom très long et nom/recherche avec caractères HTML : échappés, liens de tri qui gardent tout ;
//   - aucun UID hors d'un <details> « Détails techniques » (inventaire, recherche par UID, puces
//     inconnues, fiche), y compris pour plusieurs puces inconnues d'un même lecteur non affecté.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { openDb } from '../server/db.js';
import { createFrameServer } from '../server/http.js';
import { DUMMY_HASH } from '../server/password.js';
import { createSession } from '../server/sessions.js';
import { makeTestCerts } from './tls-fixture.js';

const NOW = '2026-11-20T09:00:00.000Z';
const KEY = Buffer.alloc(32, 0x42);
const at = (seconds) => new Date(Date.UTC(2026, 10, 20, 10, 0, seconds)).toISOString();
const LONG_NAME = `Appareil${'X'.repeat(180)}`; // 188 caractères, sans espace
const HTML_NAME = 'Sonde <b>"A&B"</b>';
const UNKNOWN = ['04AABBCCDDEE02', '04AABBCCDDEE03', '04AABBCCDDEE04'];
const ITEM_UID = '04A1B2C3D4E5F6';
let dir, db, server, port, certs, token;

// 1 Oscilloscope (puce ITEM_UID) → Atelier (scan, lecteur 1)
// 2 LONG_NAME (sans puce)        → Atelier (correction)
// 3 HTML_NAME (sans puce)        → jamais localisé
// 4 Perceuse (puce 0A0B0C0D)     → lecteur non affecté (scan, lecteur 9)
// Trois puces inconnues scannées sur le lecteur non affecté 9, à quelques secondes d'écart.
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-tri-limites-'));
  certs = makeTestCerts(dir);
  db = openDb(join(dir, 'test.db'));
  db.prepare('INSERT INTO stations (id, name, created_at) VALUES (1, ?, ?)').run('Atelier', NOW);
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at) VALUES (1, 1, ?, ?), (9, NULL, ?, ?)').run(KEY, NOW, KEY, NOW);
  const userId = db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run('alice', DUMMY_HASH, NOW).lastInsertRowid;
  const insert = db.prepare('INSERT INTO items (id, uid_nfc, name, properties, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run(1, ITEM_UID, 'Oscilloscope', '{}', '', NOW, NOW);
  insert.run(2, null, LONG_NAME, '{}', '', NOW, NOW);
  insert.run(3, null, HTML_NAME, '{}', '', NOW, NOW);
  insert.run(4, '0A0B0C0D', 'Perceuse', '{}', '', NOW, NOW);
  db.prepare('INSERT INTO location_corrections (item_id, station_id, user_id, created_at) VALUES (2, 1, ?, ?)').run(userId, at(5));
  const scan = db.prepare('INSERT INTO scans (reader_id, station_id, uid_nfc, counter, received_at) VALUES (?, ?, ?, ?, ?)');
  scan.run(1, 1, ITEM_UID, 1, at(10));
  scan.run(9, null, '0A0B0C0D', 1, at(20));
  UNKNOWN.forEach((uid, i) => scan.run(9, null, uid, i + 2, at(30 + i)));
  token = createSession(db, userId);
  server = createFrameServer(db, { tls: { cert: certs.cert, key: certs.key }, log: () => {}, loginFailureDelayMs: 0 });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); }));
});

after(() => {
  server.closeAllConnections();
  server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function get(path) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, method: 'GET', ca: certs.ca, agent: false,
      headers: { Cookie: `__Host-mt_session=${token}` },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const shownIds = (page) => {
  const body = String(page).split('<tbody>')[1];
  return body === undefined ? [] : [...body.matchAll(/href="\/items\/(\d+)"/g)].map((m) => Number(m[1]));
};
/** La page sans ses blocs <details> « Détails techniques » (seul endroit où l'UID peut figurer). */
const outsideTechnicalDetails = (page) => String(page)
  .replace(/<details\b[^>]*>(?:(?!<\/details>)[\s\S])*?D[ée]tails techniques[\s\S]*?<\/details>/g, '');
/** Texte et attributs lisibles (hors liens, actions de formulaire, champs cachés et data-*). */
const readable = (page) => outsideTechnicalDetails(page)
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/\s(?:href|action|data-[\w-]+)="[^"]*"/g, '')
  .replace(/<input type="hidden"[^>]*>/g, '');
/** Formes d'affichage possibles d'un UID : compact, par paires séparées. */
const uidForms = (uid) => {
  const pairs = uid.match(/../g);
  return [uid, pairs.join(' '), pairs.join(':'), pairs.join('-'), uid.toLowerCase()];
};
const assertNoUid = (page, uids, where) => {
  const text = readable(page);
  for (const uid of uids) for (const form of uidForms(uid)) assert.equal(text.includes(form), false, `${where} : ${form} visible`);
};

// ---------------------------------------------------------------- formulaire sans JavaScript

test('formulaire sans JS (« Filtrer ») : champs vides ignorés, tri caché gardé, pas de « sur »', async () => {
  // Ce qu'envoie le navigateur : q, champs cachés tri/ordre, puis les trois listes (form=…).
  const res = await get('/inventaire?q=&tri=depuis&ordre=asc&poste=&arrivee=&puce=');
  assert.equal(res.status, 200);
  assert.deepEqual(shownIds(res.body), [2, 1, 4, 3]); // plus ancien d'abord, jamais localisé en fin
  assert.match(res.body, /<p class="resultats" role="status">4 objets<\/p>/);
  assert.doesNotMatch(res.body, />Effacer les filtres<\/a>/);
  assert.doesNotMatch(res.body, /<option value="[^"]*" selected>/);
  assert.match(res.body, /<input type="hidden" name="tri" value="depuis">/);
  assert.match(res.body, /<input type="hidden" name="ordre" value="asc">/);
  // Même envoi avec un filtre choisi : appliqué, tri gardé.
  const one = await get('/inventaire?q=&tri=objet&ordre=desc&poste=1&arrivee=&puce=sans');
  assert.deepEqual(shownIds(one.body), [2]);
  assert.match(one.body, /<option value="1" selected>Atelier<\/option>/);
  assert.match(one.body, /<option value="sans" selected>Sans puce<\/option>/);
});

// ---------------------------------------------------------------- lecteur non affecté

test('objet vu par un lecteur non affecté : ni dans un poste, ni dans « jamais localisé », gardé par les autres filtres', async () => {
  assert.deepEqual(shownIds((await get('/inventaire?poste=1')).body).sort(), [1, 2]);
  assert.deepEqual(shownIds((await get('/inventaire?poste=jamais')).body), [3]);
  assert.ok(shownIds((await get('/inventaire?puce=avec')).body).includes(4));
  // Tri par emplacement : postes nommés, puis « lecteur non affecté », puis jamais localisé, dans les deux ordres.
  assert.deepEqual(shownIds((await get('/inventaire?tri=emplacement&ordre=asc')).body), [2, 1, 4, 3]); // égalité au poste : par nom
  assert.deepEqual(shownIds((await get('/inventaire?tri=emplacement&ordre=desc')).body), [2, 1, 4, 3]); // égalité au poste : nom A→Z quel que soit l'ordre
});

// ---------------------------------------------------------------- noms longs et caractères HTML

test('nom très long et caractères HTML : échappés dans la liste triée et filtrée, et dans l\'API', async () => {
  const res = await get('/inventaire?tri=objet&ordre=desc&puce=sans');
  assert.equal(res.status, 200);
  assert.ok(res.body.includes(`>${LONG_NAME}</a>`));
  assert.ok(res.body.includes('Sonde &lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;'));
  assert.doesNotMatch(res.body, /<b>"A&B"<\/b>/);
  const api = JSON.parse((await get('/api/recherche?tout=1&tri=objet&ordre=desc&puce=sans')).body);
  assert.deepEqual(api.resultats.map((r) => r.id), [3, 2]);
  assert.equal(api.resultats[0].nom, HTML_NAME);
  assert.equal(api.sur, 4);
});

test('recherche avec caractères spéciaux : encodée dans les liens de tri, avec les filtres', async () => {
  const q = 'sonde <b>"a&b';
  const res = await get(`/inventaire?q=${encodeURIComponent(q)}&puce=sans&tri=objet&ordre=asc`);
  assert.equal(res.status, 200);
  const links = [...res.body.matchAll(/<a class="tri" href="([^"]+)"/g)].map((m) => m[1].replaceAll('&amp;', '&'));
  assert.equal(links.length, 3);
  for (const link of links) {
    const params = new URLSearchParams(link.split('?')[1]);
    assert.equal(params.get('q'), q, link);
    assert.equal(params.get('puce'), 'sans', link);
    assert.ok(params.get('tri') !== null && params.get('ordre') !== null, link);
  }
  assert.deepEqual(shownIds(res.body), [3]);
  assert.doesNotMatch(res.body, /value="sonde <b>/);
});

// ---------------------------------------------------------------- UID masqués

test('inventaire : aucun UID visible, y compris quand on recherche par UID (qui marche toujours)', async () => {
  const uids = [ITEM_UID, '0A0B0C0D', ...UNKNOWN];
  for (const path of ['/inventaire', '/inventaire?tri=emplacement&ordre=desc&puce=avec', `/inventaire?q=${ITEM_UID}`, '/inventaire?q=04%3Aa1%3Ab2%3Ac3%3Ad4%3Ae5%3Af6', '/inventaire?q=0A0B']) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    // Recherche : la saisie de l'utilisateur est reprise telle quelle (champ, résumé) ; le tableau
    // des résultats, lui, ne montre aucun UID.
    assertNoUid(path.includes('q=') ? res.body.split('<tbody>')[1] ?? '' : res.body, uids, path);
  }
  assert.deepEqual(shownIds((await get(`/inventaire?q=${ITEM_UID}`)).body), [1]);
  assert.deepEqual(shownIds((await get('/inventaire?q=04%3Aa1%3Ab2%3Ac3%3Ad4%3Ae5%3Af6')).body), [1]);
  assert.deepEqual(shownIds((await get('/inventaire?q=0A0B&puce=avec')).body), [4]);
  const api = await get(`/api/recherche?tout=1&q=${ITEM_UID}`);
  assert.deepEqual(JSON.parse(api.body).resultats.map((r) => r.id), [1]);
  assert.equal(api.body.includes(ITEM_UID), false);
});

test('fiche : l\'UID n\'est que dans « Détails techniques »', async () => {
  const res = await get('/items/1');
  assert.equal(res.status, 200);
  assert.match(res.body, /<details class="details-techniques">\s*<summary>Détails techniques<\/summary>[\s\S]*?04 A1 B2 C3 D4 E5 F6[\s\S]*?<\/details>/);
  assertNoUid(res.body, [ITEM_UID], '/items/1');
});

test('plusieurs puces inconnues d\'un lecteur non affecté : aucune ne montre son UID, chacune a ses propres liens', async () => {
  for (const path of ['/', '/chips', '/items/2/puce', '/readers/9']) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assertNoUid(res.body, UNKNOWN, path);
  }
  const chips = await get('/chips');
  for (const uid of UNKNOWN) {
    assert.ok(chips.body.includes(`href="/chips/${uid}/new"`), uid);
    assert.ok(chips.body.includes(`href="/chips/${uid}/associate"`), uid);
  }
  assert.ok((chips.body.match(/lecteur non affecté/g) ?? []).length >= UNKNOWN.length);
  // L'API garde l'UID (liens construits par app.js) mais pas de numéro mis en forme à afficher.
  const api = JSON.parse((await get('/api/puces-inconnues?n=5')).body);
  assert.deepEqual(api.puces.map((p) => p.uid), [...UNKNOWN].reverse());
  for (const chip of api.puces) {
    assert.equal(Object.hasOwn(chip, 'numero'), false);
    assert.equal(chip.poste, null);
  }
  // Page d'association : l'UID n'est que dans « Détails techniques ».
  const associate = await get(`/chips/${UNKNOWN[0]}/associate`);
  assert.equal(associate.status, 200);
  assert.match(associate.body, /<details[^>]*>\s*<summary>Détails techniques<\/summary>[\s\S]*?04 AA BB CC DD EE 02[\s\S]*?<\/details>/);
  assertNoUid(associate.body, UNKNOWN, 'association');
});

// ---------------------------------------------------------------- compteur

test('compteur filtré au singulier : « 1 objet sur 4 »', async () => {
  const res = await get('/inventaire?poste=jamais');
  assert.match(res.body, /<p class="resultats" role="status">1 objet sur 4 ·/);
});
