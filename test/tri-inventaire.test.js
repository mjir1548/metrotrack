// Tri de la page Inventaire (?tri=objet|emplacement|depuis&ordre=asc|desc) : règles de tri
// (inventory.js, parseSort et sortItems), en-têtes cliquables et aria-sort (views.js), et
// contre un vrai serveur HTTPS en processus : page, recherche conservée, paramètres invalides,
// API du filtre pendant la frappe (/api/recherche?tout=1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { openDb } from '../server/db.js';
import { createFrameServer } from '../server/http.js';
import { listItems, parseSort, sortItems, parseFilters, hasFilters, filterItems, inventoryParams, listTypes, itemType } from '../server/inventory.js';
import { validateItemInput } from '../server/items.js';
import { inventoryPage, chipsPage, giveChipPage } from '../server/views.js';
import { formatTimeSeconds } from '../server/dates.js';
import { DUMMY_HASH } from '../server/password.js';
import { createSession } from '../server/sessions.js';
import { makeTestCerts } from './tls-fixture.js';

const NOW = '2026-11-20T09:00:00.000Z';
const KEY = Buffer.alloc(32, 0x42);
const USER = { username: 'alice', csrf: 'x' };
const at = (seconds) => new Date(Date.UTC(2026, 10, 20, 10, 0, seconds)).toISOString();
let dir, db, server, port, certs, token;

// Jeu de données : noms et postes avec accents, majuscules et nombres, deux objets à la même
// heure d'arrivée (égalité), un objet sur un lecteur non affecté, deux jamais localisés.
//   1 zèbre   → atelier       (t 10)        5 banane  → Banc 10 (t 20)
//   2 Âne     → Étuve         (t 30)        6 Éclair  → lecteur non affecté (t 40)
//   3 abricot → jamais localisé             7 Yaourt  → jamais localisé
//   4 Banane  → Banc 2        (t 20)
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-tri-'));
  certs = makeTestCerts(dir);
  db = openDb(join(dir, 'test.db'));
  db.prepare('INSERT INTO stations (id, name, created_at) VALUES (1, ?, ?), (2, ?, ?), (3, ?, ?), (4, ?, ?)')
    .run('Étuve', NOW, 'atelier', NOW, 'Banc 10', NOW, 'Banc 2', NOW);
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at) VALUES (9, NULL, ?, ?)').run(KEY, NOW);
  const userId = db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run('alice', DUMMY_HASH, NOW).lastInsertRowid;
  const insert = db.prepare('INSERT INTO items (id, uid_nfc, name, properties, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  insert.run(1, '04A1B2C3D4E5F6', 'zèbre', '{}', '', NOW, NOW);
  insert.run(2, null, 'Âne', '{}', '', NOW, NOW);
  insert.run(3, null, 'abricot', '{}', '', NOW, NOW);
  insert.run(4, null, 'Banane', '{}', '', NOW, NOW);
  insert.run(5, null, 'banane', '{}', '', NOW, NOW);
  insert.run(6, '0A0B0C0D', 'Éclair', '{}', '', NOW, NOW);
  insert.run(7, null, 'Yaourt', '{}', '', NOW, NOW);
  const correct = db.prepare('INSERT INTO location_corrections (item_id, station_id, user_id, created_at) VALUES (?, ?, ?, ?)');
  correct.run(1, 2, userId, at(10));
  correct.run(2, 1, userId, at(30));
  correct.run(4, 4, userId, at(20));
  correct.run(5, 3, userId, at(20));
  db.prepare('INSERT INTO scans (reader_id, station_id, uid_nfc, counter, received_at) VALUES (9, NULL, ?, 1, ?)').run('0A0B0C0D', at(40));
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

const ids = (rows) => rows.map((row) => row.id);
const sorted = (key, order) => ids(sortItems(listItems(db, ''), { key, order }));
/** Numéros des fiches du tableau, dans l'ordre affiché. */
const shownIds = (page) => [...String(page).split('<tbody>')[1].matchAll(/href="\/items\/(\d+)"/g)].map((m) => Number(m[1]));
/** En-têtes du tableau : [{html}] ; et celui qui porte aria-sort. */
const headers = (page) => [...String(page).matchAll(/<th scope="col"[^>]*>.*?<\/th>/g)].map((m) => m[0]);

// ---------------------------------------------------------------- parseSort

test('parseSort : colonnes connues, ordre naturel par défaut, valeurs inconnues ignorées', () => {
  assert.deepEqual(parseSort('objet', null), { key: 'objet', order: 'asc' });
  assert.deepEqual(parseSort('emplacement', undefined), { key: 'emplacement', order: 'asc' });
  assert.deepEqual(parseSort('depuis', null), { key: 'depuis', order: 'desc' });
  assert.deepEqual(parseSort('depuis', 'asc'), { key: 'depuis', order: 'asc' });
  assert.deepEqual(parseSort('objet', 'desc'), { key: 'objet', order: 'desc' });
  assert.deepEqual(parseSort('objet', 'DESC'), { key: 'objet', order: 'asc' });
  assert.deepEqual(parseSort('emplacement', 'n\'importe'), { key: 'emplacement', order: 'asc' });
  for (const bad of [null, undefined, '', 'Objet', 'nom', 'toString', '__proto__', 'constructor', 'objet ', 42]) {
    assert.equal(parseSort(bad, 'asc'), null, String(bad));
  }
});

// ---------------------------------------------------------------- sortItems

test('tri par objet : A→Z sans tenir compte de la casse ni des accents, puis inverse', () => {
  assert.deepEqual(sorted('objet', 'asc'), [3, 2, 4, 5, 6, 7, 1]);
  assert.deepEqual(sorted('objet', 'desc'), [1, 7, 6, 5, 4, 2, 3]);
  // Sans tri choisi : même ordre que objet A→Z (comportement d'avant).
  assert.deepEqual(ids(listItems(db, '')), [3, 2, 4, 5, 6, 7, 1]);
});

test('tri par emplacement : postes nommés A→Z (accents, casse, nombres), puis lecteur non affecté, puis jamais localisés', () => {
  // atelier, Banc 2, Banc 10, Étuve, lecteur non affecté, puis jamais localisés par nom.
  assert.deepEqual(sorted('emplacement', 'asc'), [1, 4, 5, 2, 6, 3, 7]);
  // Inverse : postes Z→A ; lecteur non affecté puis jamais localisés restent en fin (par nom).
  assert.deepEqual(sorted('emplacement', 'desc'), [2, 5, 4, 1, 6, 3, 7]);
});

test('tri par depuis : le plus récent d\'abord, égalités par nom, jamais localisés en fin', () => {
  // t40 Éclair, t30 Âne, t20 Banane/banane (même nom à la casse près : numéro de fiche), t10 zèbre.
  assert.deepEqual(sorted('depuis', 'desc'), [6, 2, 4, 5, 1, 3, 7]);
  assert.deepEqual(sorted('depuis', 'asc'), [1, 4, 5, 2, 6, 3, 7]);
});

test('tri par emplacement : égalité de poste départagée par le nom', () => {
  const rows = [
    { id: 1, name: 'Zinc', at: at(1), arrived_at: at(1), station_id: 1, station_name: 'Atelier' },
    { id: 2, name: 'écrou', at: at(2), arrived_at: at(2), station_id: 1, station_name: 'atelier' },
    { id: 3, name: 'Bride', at: at(3), arrived_at: at(3), station_id: 1, station_name: 'ATELIER' },
  ];
  assert.deepEqual(ids(sortItems(rows, { key: 'emplacement', order: 'asc' })), [3, 2, 1]);
  assert.deepEqual(ids(sortItems(rows, { key: 'emplacement', order: 'desc' })), [3, 2, 1]);
});

test('sortItems ne modifie pas la liste reçue', () => {
  const rows = listItems(db, '');
  const before = ids(rows);
  sortItems(rows, { key: 'depuis', order: 'desc' });
  assert.deepEqual(ids(rows), before);
});

// ---------------------------------------------------------------- en-têtes (views.js)

test('en-têtes : liens de tri, aria-sort et flèche sur la colonne active', () => {
  const items = listItems(db, '');
  // Sans tri ni recherche : « Objet » actif (A→Z), son lien inverse l'ordre.
  let ths = headers(inventoryPage(USER, { query: '', items, now: Date.now() }));
  assert.equal(ths.length, 3);
  assert.match(ths[0], /aria-sort="ascending"/);
  assert.match(ths[0], /href="\/inventaire\?tri=objet&amp;ordre=desc"/);
  assert.match(ths[0], /<span class="tri-icone tri-icone--asc"><svg class="ic" aria-hidden="true"><use href="#i-chevron"><\/use><\/svg><\/span>/);
  assert.match(ths[0], /title="Trier de Z à A"/);
  assert.match(ths[1], /href="\/inventaire\?tri=emplacement&amp;ordre=asc"/);
  assert.match(ths[2], /href="\/inventaire\?tri=depuis&amp;ordre=desc"/);
  assert.doesNotMatch(ths[1] + ths[2], /aria-sort/);
  // Colonnes inactives : chevron atténué (cliquable), infobulle de l'action.
  assert.match(ths[1], /tri-icone--aucun/);
  assert.match(ths[2], /title="Trier du plus récent au plus ancien"/);

  // Tri « depuis » le plus récent d'abord : chevron vers le bas, le lien propose l'ordre inverse.
  ths = headers(inventoryPage(USER, { query: '', items, sort: { key: 'depuis', order: 'desc' }, now: Date.now() }));
  assert.match(ths[2], /aria-sort="descending"/);
  assert.match(ths[2], /tri-icone--desc/);
  assert.match(ths[2], /href="\/inventaire\?tri=depuis&amp;ordre=asc"/);
  assert.match(ths[2], /trier du plus ancien au plus récent/);
  assert.match(ths[0], /href="\/inventaire\?tri=objet&amp;ordre=asc"/);
  assert.doesNotMatch(ths[0] + ths[1], /aria-sort/);
  assert.equal((ths.join('').match(/aria-sort/g) ?? []).length, 1);
});

test('en-têtes pendant une recherche : la saisie est gardée (encodée), aucun tri actif par défaut', () => {
  const query = 'ban & <b>"x"';
  const page = String(inventoryPage(USER, { query, items: listItems(db, ''), now: Date.now() }));
  const ths = headers(page);
  assert.doesNotMatch(ths.join(''), /aria-sort/);
  const expected = new URLSearchParams({ q: query, tri: 'objet', ordre: 'asc' }).toString().replaceAll('&', '&amp;');
  assert.ok(ths[0].includes(`href="/inventaire?${expected}"`), ths[0]);
  assert.doesNotMatch(page, /<b>"x"/);
  // Tri choisi pendant une recherche : « Effacer » et le formulaire le gardent.
  const sortedPage = String(inventoryPage(USER, { query, items: [], sort: { key: 'emplacement', order: 'desc' }, now: Date.now() }));
  assert.match(sortedPage, /<a href="\/inventaire\?tri=emplacement&amp;ordre=desc">Effacer<\/a>/);
  assert.match(sortedPage, /<input type="hidden" name="tri" value="emplacement"><input type="hidden" name="ordre" value="desc">/);
});

// ---------------------------------------------------------------- serveur

test('GET /inventaire?tri=… : chaque tri et son inverse', async () => {
  const cases = [
    ['', [3, 2, 4, 5, 6, 7, 1]],
    ['?tri=objet', [3, 2, 4, 5, 6, 7, 1]],
    ['?tri=objet&ordre=desc', [1, 7, 6, 5, 4, 2, 3]],
    ['?tri=emplacement', [1, 4, 5, 2, 6, 3, 7]],
    ['?tri=emplacement&ordre=desc', [2, 5, 4, 1, 6, 3, 7]],
    ['?tri=depuis', [6, 2, 4, 5, 1, 3, 7]],
    ['?tri=depuis&ordre=asc', [1, 4, 5, 2, 6, 3, 7]],
  ];
  for (const [search, expected] of cases) {
    const res = await get(`/inventaire${search}`);
    assert.equal(res.status, 200, search);
    assert.deepEqual(shownIds(res.body), expected, search);
  }
});

test('GET /inventaire : recherche conservée, pertinence par défaut, tri imposé par le clic', async () => {
  // « ban » : Banane et banane (même rang, nom puis numéro de fiche).
  const plain = await get('/inventaire?q=ban');
  assert.deepEqual(shownIds(plain.body), [4, 5]);
  assert.doesNotMatch(plain.body, /aria-sort/);
  assert.match(plain.body, /href="\/inventaire\?q=ban&amp;tri=depuis&amp;ordre=desc"/);
  const sortedRes = await get('/inventaire?q=ban&tri=emplacement&ordre=asc');
  assert.deepEqual(shownIds(sortedRes.body), [4, 5]); // Banc 2 avant Banc 10
  const reversed = await get('/inventaire?q=ban&tri=emplacement&ordre=desc');
  assert.deepEqual(shownIds(reversed.body), [5, 4]);
  assert.match(reversed.body, /href="\/inventaire\?q=ban&amp;tri=emplacement&amp;ordre=asc"/);
  assert.match(reversed.body, /aria-sort="descending"/);
});

test('GET /inventaire : paramètres invalides ignorés, jamais d\'erreur', async () => {
  const defaults = [3, 2, 4, 5, 6, 7, 1];
  for (const search of [
    '?tri=inconnu', '?tri=', '?ordre=desc', '?tri=__proto__&ordre=desc', '?tri=OBJET', '?tri=%00',
    '?tri=objet%20', '?tri[]=objet', '?tri=constructor', `?tri=${'x'.repeat(5000)}`, '?tri=%E9', '?tri=%ZZ',
  ]) {
    const res = await get(`/inventaire${search}`);
    assert.equal(res.status, 200, search);
    assert.deepEqual(shownIds(res.body), defaults, search);
  }
  // Colonne connue, ordre inconnu : ordre naturel de la colonne.
  const res = await get('/inventaire?tri=depuis&ordre=haut');
  assert.equal(res.status, 200);
  assert.deepEqual(shownIds(res.body), [6, 2, 4, 5, 1, 3, 7]);
  // Paramètre répété : le premier compte (URLSearchParams.get).
  assert.deepEqual(shownIds((await get('/inventaire?tri=depuis&tri=objet&ordre=asc')).body), [1, 4, 5, 2, 6, 3, 7]);
});

test('GET /api/recherche?tout=1 : même tri que la page (filtre pendant la frappe)', async () => {
  const apiIds = async (search) => {
    const res = await get(`/api/recherche?tout=1${search}`);
    assert.equal(res.status, 200, search);
    return JSON.parse(res.body).resultats.map((r) => r.id);
  };
  assert.deepEqual(await apiIds('&q='), [3, 2, 4, 5, 6, 7, 1]);
  assert.deepEqual(await apiIds('&q=&tri=depuis'), [6, 2, 4, 5, 1, 3, 7]);
  assert.deepEqual(await apiIds('&q=&tri=emplacement&ordre=desc'), [2, 5, 4, 1, 6, 3, 7]);
  assert.deepEqual(await apiIds('&q=ban&tri=emplacement&ordre=desc'), [5, 4]);
  assert.deepEqual(await apiIds('&q=&tri=nimporte&ordre=desc'), [3, 2, 4, 5, 6, 7, 1]);
});

// ---------------------------------------------------------------- filtres

test('parseFilters : postes existants, listes fixes, valeurs inconnues ignorées', () => {
  const ids = [1, 2, 42];
  assert.deepEqual(parseFilters({ poste: '42', arrivee: '7j', puce: 'sans' }, ids), { station: 42, arrival: '7j', chip: 'sans', type: null });
  assert.deepEqual(parseFilters({ poste: 'jamais', arrivee: null, puce: null }, ids), { station: 'jamais', arrival: null, chip: null, type: null });
  for (const poste of ['3', '0', '01', '-1', '1.0', ' 1', 'JAMAIS', '', null, '1e1', '99999999999999999']) {
    assert.equal(parseFilters({ poste, arrivee: null, puce: null }, ids).station, null, String(poste));
  }
  assert.equal(parseFilters({ poste: null, arrivee: 'hier', puce: 'AVEC' }, ids).arrival, null);
  assert.equal(parseFilters({ poste: null, arrivee: 'hier', puce: 'AVEC' }, ids).chip, null);
  assert.equal(hasFilters({ station: null, arrival: null, chip: null }), false);
  assert.equal(hasFilters({ station: null, arrival: null, chip: 'avec' }), true);
});

test('filterItems : emplacement, puce et date d\'arrivée, combinables', () => {
  const rows = listItems(db, '');
  const pick = (filters) => ids(filterItems(rows, { station: null, arrival: null, chip: null, ...filters }, Date.parse(at(50)), 'UTC'));
  assert.deepEqual(pick({}), ids(rows));
  assert.deepEqual(pick({ station: 1 }), [2]);
  assert.deepEqual(pick({ station: 'jamais' }), [3, 7]);
  assert.deepEqual(pick({ chip: 'avec' }), [6, 1]);
  assert.deepEqual(pick({ chip: 'sans' }), [3, 2, 4, 5, 7]);
  assert.deepEqual(pick({ chip: 'sans', station: 'jamais' }), [3, 7]);
  assert.deepEqual(pick({ chip: 'avec', station: 1 }), []);
  // Date : les jamais localisés sont exclus ; arrivée prise sur arrived_at.
  assert.deepEqual(pick({ arrival: 'aujourdhui' }), [2, 4, 5, 6, 1]);
  assert.deepEqual(pick({ arrival: '7j' }), [2, 4, 5, 6, 1]);
  assert.deepEqual(pick({ arrival: 'plus-7j' }), []);
});

test('filterItems : bornes des dates (aujourd\'hui calendaire, 7 et 30 jours glissants)', () => {
  const now = Date.parse('2026-11-20T08:00:00.000Z');
  const day = 24 * 60 * 60 * 1000;
  const row = (id, ms) => ({ id, name: `o${id}`, uid_nfc: null, at: new Date(ms).toISOString(), arrived_at: new Date(ms).toISOString(), station_id: 1 });
  const rows = [
    row(1, now - 60_000), //                       il y a 1 min (aujourd'hui)
    row(2, Date.parse('2026-11-19T23:59:00.000Z')), // hier soir (UTC)
    row(3, now - 7 * day), //                       exactement 7 jours
    row(4, now - 7 * day - 1), //                   juste plus de 7 jours
    row(5, now - 31 * day), //                      plus de 30 jours
    { id: 6, name: 'o6', uid_nfc: null, at: null, arrived_at: null, station_id: null },
  ];
  const pick = (arrival) => ids(filterItems(rows, { station: null, arrival, chip: null }, now, 'UTC'));
  assert.deepEqual(pick('aujourdhui'), [1]);
  assert.deepEqual(pick('7j'), [1, 2, 3]);
  assert.deepEqual(pick('plus-7j'), [4, 5]);
  assert.deepEqual(pick('plus-30j'), [5]);
});

test('inventoryParams : ordre fixe q, filtres, tri ; parties absentes omises', () => {
  assert.equal(inventoryParams().toString(), '');
  assert.equal(inventoryParams({ query: 'a b', filters: { station: 'jamais', arrival: '7j', chip: 'sans' }, sort: { key: 'depuis', order: 'asc' } }).toString(),
    'q=a+b&poste=jamais&arrivee=7j&puce=sans&tri=depuis&ordre=asc');
});

test('GET /inventaire : filtres, compteur « N objets sur M », options cochées, liens qui gardent tout', async () => {
  const res = await get('/inventaire?poste=jamais&tri=objet&ordre=desc');
  assert.equal(res.status, 200);
  assert.deepEqual(shownIds(res.body), [7, 3]);
  assert.match(res.body, /<p class="resultats" role="status">2 objets sur 7 · <a href="\/inventaire\?tri=objet&amp;ordre=desc">Effacer les filtres<\/a><\/p>/);
  assert.match(res.body, /<option value="jamais" selected>Jamais localisé<\/option>/);
  assert.match(res.body, /<option value="1">Étuve<\/option>/);
  // Les en-têtes de tri gardent le filtre ; le formulaire garde le tri.
  assert.match(res.body, /href="\/inventaire\?poste=jamais&amp;tri=objet&amp;ordre=asc"/);
  assert.match(res.body, /<select id="filtre-poste" name="poste" form="recherche-inventaire">/);
  assert.match(res.body, /<input type="hidden" name="tri" value="objet">/);
  assert.match(res.body, /<label for="filtre-arrivee">Depuis<\/label>/);
  // Filtre et recherche ensemble.
  const both = await get('/inventaire?q=ban&poste=3');
  assert.deepEqual(shownIds(both.body), [5]);
  assert.match(both.body, /1 résultat sur 2 pour «&nbsp;ban&nbsp;» · <a href="\/inventaire\?poste=3">Effacer<\/a> · <a href="\/inventaire\?q=ban">Effacer les filtres<\/a>/);
  // Puce.
  assert.deepEqual(shownIds((await get('/inventaire?puce=avec')).body), [6, 1]);
  assert.deepEqual(shownIds((await get('/inventaire?puce=sans&tri=emplacement')).body), [4, 5, 2, 3, 7]);
});

test('GET /inventaire : aucun objet ne correspond aux filtres → état vide clair', async () => {
  const res = await get('/inventaire?poste=1&puce=avec');
  assert.equal(res.status, 200);
  assert.match(res.body, /Aucun objet ne correspond à ces filtres\./);
  assert.match(res.body, /<a class="bouton bouton-secondaire" href="\/inventaire">Effacer les filtres<\/a>/);
  assert.doesNotMatch(res.body, /<tbody>/);
  assert.match(res.body, /0 objet sur 7/);
});

test('GET /inventaire : filtres inconnus ignorés, sans erreur', async () => {
  for (const search of ['?poste=999', '?poste=abc', '?arrivee=demain', '?puce=peut-etre', '?poste=&arrivee=&puce=', '?poste=1%00', '?poste=__proto__']) {
    const res = await get(`/inventaire${search}`);
    assert.equal(res.status, 200, search);
    assert.deepEqual(shownIds(res.body), [3, 2, 4, 5, 6, 7, 1], search);
    assert.match(res.body, /<p class="resultats" role="status">7 objets<\/p>/, search);
    assert.doesNotMatch(res.body, />Effacer les filtres<\/a>/, search);
  }
});

test('GET /api/recherche?tout=1 : filtres appliqués, « sur » seulement si un filtre est actif', async () => {
  const api = async (search) => JSON.parse((await get(`/api/recherche?tout=1${search}`)).body);
  const filtered = await api('&q=&poste=jamais');
  assert.deepEqual(filtered.resultats.map((r) => r.id), [3, 7]);
  assert.equal(filtered.total, 2);
  assert.equal(filtered.sur, 7);
  const plain = await api('&q=&poste=999');
  assert.equal(plain.total, 7);
  assert.equal(Object.hasOwn(plain, 'sur'), false);
});

// ---------------------------------------------------------------- deuxième passe

test('filtre « Lecteur non affecté » : proposé seulement s\'il sert, appliqué, valeur gardée', async () => {
  const res = await get('/inventaire?poste=non-affecte');
  assert.equal(res.status, 200);
  assert.deepEqual(shownIds(res.body), [6]);
  assert.match(res.body, /<option value="non-affecte" selected>Lecteur non affecté<\/option>/);
  assert.match(res.body, /<option value="">Tous les emplacements<\/option>/);
  assert.match(res.body, /1 objet sur 7/);
  // Aucun objet sur un lecteur non affecté dans la recherche : l'option n'est pas proposée.
  const none = await get('/inventaire?q=ban');
  assert.doesNotMatch(none.body, /value="non-affecte"/);
  assert.deepEqual(parseFilters({ poste: 'non-affecte', arrivee: null, puce: null }, []).station, 'non-affecte');
  // Libellés des dates.
  assert.match(res.body, /<option value="7j">Moins de 7 jours<\/option>/);
});

test('compteur : accord sur le nombre affiché, séparateur de milliers', () => {
  const page = (items, total, query = '', filters = { station: 'jamais', arrival: null, chip: null }) => String(inventoryPage(USER, { query, items, total, filters, now: Date.now() }));
  const row = { id: 1, name: 'a', at: null, arrived_at: null, station_id: null, station_name: null, reader_id: null };
  assert.match(page([row], 25), /<p class="resultats" role="status">1 objet sur 25 · /);
  assert.match(page([row, { ...row, id: 2 }], 1234), /2 objets sur 1.234/);
  assert.match(page([row], 12, 'fluke'), /1 résultat sur 12 pour «&nbsp;fluke&nbsp;»/);
  assert.match(page([], 7), /0 objet sur 7/);
});

test('poste supprimé : pastille « poste supprimé », trié après les postes nommés', () => {
  const now = Date.now();
  const gone = { id: 1, name: 'Vieux', uid_nfc: null, at: at(1), arrived_at: at(1), station_id: 99, station_name: null, reader_id: null };
  const named = { id: 2, name: 'Neuf', uid_nfc: null, at: at(2), arrived_at: at(2), station_id: 1, station_name: 'Zone', reader_id: null };
  const loose = { id: 3, name: 'Libre', uid_nfc: null, at: at(3), arrived_at: at(3), station_id: null, station_name: null, reader_id: 9 };
  assert.match(String(inventoryPage(USER, { query: '', items: [gone], now })), /<span class="etat etat-poste">poste supprimé<\/span>/);
  for (const order of ['asc', 'desc']) assert.deepEqual(ids(sortItems([gone, loose, named], { key: 'emplacement', order })), [2, 3, 1], order);
});

test('puces inconnues indistinguables : heure aux secondes, infobulle aux secondes, ordre annoncé', () => {
  const now = Date.parse(at(59));
  const chip = (uid, seconds, station = 1) => ({ uid, received_at: at(seconds), station_id: station, station_name: 'Atelier', reader_id: 1, scan_count: 1 });
  const chips = [chip('AA000002', 32), chip('AA000001', 5), chip('AA000003', 1, 2)];
  chips[2].station_name = 'Labo';
  const list = String(chipsPage(USER, { chips, now }));
  assert.ok(list.includes(`>à ${formatTimeSeconds(at(32))}</time>`), 'même poste, même minute : heure aux secondes');
  assert.ok(list.includes(`>à ${formatTimeSeconds(at(5))}</time>`));
  assert.ok(!list.includes(`>à ${formatTimeSeconds(at(1))}</time>`), 'puce seule à son poste : ancienneté');
  assert.match(list, /title="[^"]*\d\d:\d\d:\d\d"/);
  assert.match(list, /3 nouvelles puces · la plus récente en premier/);
  const give = String(giveChipPage(USER, { item: { id: 1, name: 'Objet', uid_nfc: null }, chips, more: false, owners: new Map(), now }));
  assert.ok(give.includes(`Scannée <time datetime="${at(32)}"`) && give.includes(`>à ${formatTimeSeconds(at(32))}</time>`));
  assert.match(give, /la plus récente en premier/);
});

test('listes des lecteurs et fiche d\'un poste : sans numéro de boîtier ; page d\'un lecteur : lien vers la puce inconnue', async () => {
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at) VALUES (12, 1, ?, ?)').run(KEY, NOW);
  db.prepare('INSERT INTO scans (reader_id, station_id, uid_nfc, counter, received_at) VALUES (12, 1, ?, 1, ?)').run('0C0C0C0C', at(45));
  const readers = (await get('/readers')).body;
  assert.doesNotMatch(readers, /N°&nbsp;boîtier|numero-secondaire/);
  assert.doesNotMatch((await get('/stations/1')).body, /numero-secondaire/);
  const reader = (await get('/readers/12')).body;
  assert.match(reader, /Numéro à configurer dans le boîtier/);
  assert.ok(reader.includes('<a class="lien-simple" href="/chips/0C0C0C0C/associate">puce inconnue</a>'));
});

// ---------------------------------------------------------------- type d'objet

test('type : colonne et filtre absents tant qu\'aucune fiche n\'a de type', async () => {
  const res = await get('/inventaire');
  assert.doesNotMatch(res.body, /id="filtre-type"/);
  assert.doesNotMatch(res.body, />Type<span class="visuellement-cache">/);
  assert.equal(listTypes(db).length, 0);
  // Formulaire d'une nouvelle fiche : ligne « Type » proposée, sans liste de types.
  const form = (await get('/items/new')).body;
  assert.match(form, /<input id="prop-key-1" name="prop_key" value="Type"/);
  assert.doesNotMatch(form, /<datalist/);
});

test('type : propriété « Type » ou « Catégorie », tri, filtre, sans type en fin, datalist', async () => {
  const insert = db.prepare('INSERT INTO items (id, uid_nfc, name, properties, notes, created_at, updated_at) VALUES (?, NULL, ?, ?, ?, ?, ?)');
  insert.run(20, 'Clé', JSON.stringify({ Type: 'Outillage' }), '', NOW, NOW);
  insert.run(21, 'Pince', JSON.stringify({ Marque: 'Facom', 'catégorie': 'outillage' }), '', NOW, NOW);
  insert.run(22, 'Sonde', JSON.stringify({ TYPE: ' Mesure ' }), '', NOW, NOW);
  insert.run(23, 'Ruban', JSON.stringify({ Type: '  ' }), '', NOW, NOW);
  assert.equal(itemType(JSON.stringify({ Catégorie: 'A', Type: 'B' })), 'B', 'Type avant Catégorie');
  assert.deepEqual(listTypes(db), ['Mesure', 'Outillage']);

  const res = await get('/inventaire?tri=type');
  assert.equal(res.status, 200);
  const shown = shownIds(res.body);
  assert.deepEqual(shown.slice(0, 3), [22, 20, 21], 'Mesure, puis Outillage (Clé, Pince)');
  assert.ok(shown.indexOf(23) > 2, 'type vide : sans type, en fin');
  const desc = shownIds((await get('/inventaire?tri=type&ordre=desc')).body);
  assert.deepEqual(desc.slice(0, 3), [20, 21, 22], 'Z→A, égalités par nom');
  assert.match(res.body, /<th scope="col" aria-sort="ascending"><a class="tri" href="[^"]*tri=type&amp;ordre=desc"/);
  assert.match(res.body, /<td data-label="Type">Mesure<\/td>/);
  assert.match(res.body, /<option value="Outillage">Outillage<\/option><option value="-">Sans type<\/option>/);

  assert.deepEqual(shownIds((await get('/inventaire?type=Outillage')).body), [20, 21]);
  assert.deepEqual(shownIds((await get('/inventaire?type=OUTILLAGE')).body), [20, 21], 'casse ignorée');
  const none = shownIds((await get('/inventaire?type=-')).body);
  assert.ok(!none.includes(20) && !none.includes(22) && none.includes(23));
  const bogus = await get('/inventaire?type=Inconnu');
  assert.equal(bogus.status, 200);
  assert.doesNotMatch(bogus.body, />Effacer les filtres<\/a>/);
  // Le filtre est gardé dans les liens de tri ; l'API l'applique et donne le type.
  const kept = await get('/inventaire?type=Mesure&q=son');
  assert.match(kept.body, /href="\/inventaire\?q=son&amp;type=Mesure&amp;tri=objet&amp;ordre=asc"/);
  const api = JSON.parse((await get('/api/recherche?tout=1&q=&type=Outillage&tri=objet&ordre=desc')).body);
  assert.deepEqual(api.resultats.map((r) => [r.id, r.type]), [[21, 'outillage'], [20, 'Outillage']]);
  assert.equal(api.sur, 11);

  // Formulaire : datalist des types existants sur la valeur de la ligne « Type ».
  const form = (await get('/items/new')).body;
  assert.match(form, /<input id="prop-value-1" name="prop_value" value="" maxlength="\d+" autocomplete="off" list="types-existants">/);
  assert.match(form, /<datalist id="types-existants">\n<option value="Mesure"><\/option>\n<option value="Outillage"><\/option>\n<\/datalist>/);
});

test('type : ligne « Type » laissée vide ignorée à l\'enregistrement', () => {
  const result = validateItemInput({ name: 'Objet', notes: '', keys: ['Type', 'Marque'], values: ['', 'Fluke'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.item.properties, [['Marque', 'Fluke']]);
  const typed = validateItemInput({ name: 'Objet', notes: '', keys: ['Type'], values: ['Outillage'] });
  assert.deepEqual(typed.item.properties, [['Type', 'Outillage']]);
});
