// Deuxième passe du tri et des filtres de l'Inventaire (D-028), contre un vrai serveur HTTPS en
// processus :
//   - compteur unique accordé sur le nombre affiché, identique côté serveur et côté app.js
//     (fonction inventoryCount extraite telle quelle de web/static/app.js) ;
//   - /api/recherche?tout=1 avec les filtres et le tri = la page (même ordre, mêmes libellés) ;
//   - libellés des filtres, option « Lecteur non affecté » conditionnelle ;
//   - tri par emplacement : postes nommés, puis non affecté, poste supprimé, jamais localisé ;
//   - puces inconnues au même lieu dans la même minute : heure aux secondes ;
//   - numéro de lecteur retiré des listes, lien « puce inconnue » sur la page d'un lecteur ;
//   - paramètres hostiles : jamais d'erreur 500.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { openDb } from '../server/db.js';
import { createFrameServer } from '../server/http.js';
import { DUMMY_HASH } from '../server/password.js';
import { createSession } from '../server/sessions.js';
import { formatTimeSeconds } from '../server/dates.js';
import { makeTestCerts } from './tls-fixture.js';

const KEY = Buffer.alloc(32, 0x24);
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const MINUTE = Math.floor((NOW - 5 * 60_000) / 60_000) * 60_000; // début d'une minute, il y a 5 à 6 min
// Puces inconnues : C1 et C2 au poste Banc dans la même minute ; C3 au même poste, 30 min plus tôt.
const C1 = '04CC000000C001';
const C2 = '04CC000000C002';
const C3 = '04CC000000C003';
// C4 et C5 : poste Atelier, aujourd'hui, à 30 min d'écart, il y a plus de 2 h (même ancienneté affichée).
const C4 = '04CC000000C004';
const C5 = '04CC000000C005';
let dir, db, server, port, certs, token;

// 1 Banane          (puce)  → Atelier (lecteur 1), il y a 1 h
// 2 Bancal          (sans)  → jamais localisé
// 3 Perceuse        (puce)  → lecteur non affecté 9, il y a 2 h
// 4 Objet fantôme   (puce)  → poste supprimé (scan au poste 50, supprimé ensuite)
// 5 Zèbre           (puce)  → Banc (lecteur 2), il y a 10 jours
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'metrotrack-tri-v2-'));
  certs = makeTestCerts(dir);
  db = openDb(join(dir, 'test.db'));
  const created = iso(NOW - 30 * 86_400_000);
  db.prepare('INSERT INTO stations (id, name, created_at) VALUES (1, ?, ?), (2, ?, ?), (50, ?, ?)').run('Atelier', created, 'Banc', created, 'Fantôme', created);
  db.prepare('INSERT INTO readers (id, station_id, aead_key, created_at, name) VALUES (1, 1, ?, ?, ?), (2, 2, ?, ?, ?), (9, NULL, ?, ?, ?)')
    .run(KEY, created, 'Lecteur atelier', KEY, created, 'Lecteur banc', KEY, created, 'Lecteur volant');
  const userId = db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run('alice', DUMMY_HASH, created).lastInsertRowid;
  const item = db.prepare('INSERT INTO items (id, uid_nfc, name, properties, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  item.run(1, '0A000001', 'Banane', '{}', '', created, created);
  item.run(2, null, 'Bancal', '{}', '', created, created);
  item.run(3, '0A000003', 'Perceuse', '{}', '', created, created);
  item.run(4, '0A000004', 'Objet fantôme', '{}', '', created, created);
  item.run(5, '0A000005', 'Zèbre', '{}', '', created, created);
  const scan = db.prepare('INSERT INTO scans (reader_id, station_id, uid_nfc, counter, received_at) VALUES (?, ?, ?, ?, ?)');
  scan.run(1, 1, '0A000001', 1, iso(NOW - 3_600_000));
  scan.run(9, null, '0A000003', 1, iso(NOW - 7_200_000));
  scan.run(1, 50, '0A000004', 2, iso(NOW - 3 * 86_400_000));
  scan.run(2, 2, '0A000005', 1, iso(NOW - 10 * 86_400_000));
  scan.run(2, 2, C3, 2, iso(MINUTE - 30 * 60_000));
  scan.run(2, 2, C1, 3, iso(MINUTE + 10_000));
  scan.run(2, 2, C2, 4, iso(MINUTE + 40_000));
  scan.run(1, 1, C5, 3, iso(NOW - 160 * 60_000));
  scan.run(1, 1, C4, 4, iso(NOW - 130 * 60_000));
  // Poste supprimé alors qu'un scan y renvoie encore (état d'une base ancienne ou réparée à la main).
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare('DELETE FROM stations WHERE id = 50').run();
  db.exec('PRAGMA foreign_keys = ON');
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

const decode = (s) => s.replace(/&nbsp;/g, '\u00a0').replace(/&#39;/g, '\'').replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const text = (h) => decode(String(h).replace(/<[^>]*>/g, '')).replace(/[ \t\r\n]+/g, ' ').trim(); // espaces insécables gardés
/** Compteur de la page, sans les liens « Effacer » et « Effacer les filtres ». */
const counter = (page) => text(page.match(/<p class="resultats" role="status">([\s\S]*?)<\/p>/)?.[1] ?? '').replace(/ · Effacer.*$/, '');
/** Lignes du tableau : [{id, place}]. */
const rows = (page) => {
  const body = String(page).split('<tbody>')[1]?.split('</tbody>')[0] ?? '';
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => ({
    id: Number(m[1].match(/href="\/items\/(\d+)"/)[1]),
    place: text(m[1].match(/<td[^>]*data-label="Emplacement"[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? ''),
  }));
};

// inventoryCount d'app.js, extraite telle quelle (avec sa dépendance quoted).
const APP = readFileSync(new URL('../web/static/app.js', import.meta.url), 'utf8');
const jsInventoryCount = (() => {
  const quoted = APP.match(/const quoted = \(text\) => `[^`]*`;/)[0];
  const fn = APP.match(/function inventoryCount\(query, shown, sur\) \{[\s\S]*?\n {2}\}/)[0];
  return new Function('NBSP', `${quoted}\n${fn}\nreturn inventoryCount;`)('\u00a0');
})();

// ---------------------------------------------------------------- compteur

test('compteur : accordé sur le nombre affiché, « sur M » seulement avec un filtre', async () => {
  const cases = [
    ['/inventaire', '5 objets'],
    ['/inventaire?poste=jamais', '1 objet sur 5'],
    ['/inventaire?poste=2&puce=sans', '0 objet sur 5'],
    ['/inventaire?q=ban', '2 résultats pour « ban »'],
    ['/inventaire?q=ban&poste=1', '1 résultat sur 2 pour « ban »'],
    ['/inventaire?q=ban&puce=avec&tri=objet&ordre=desc', '1 résultat sur 2 pour « ban »'],
    ['/inventaire?poste=50', '5 objets'], // poste supprimé : filtre inconnu, ignoré
  ];
  for (const [path, expected] of cases) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.equal(counter(res.body), expected.replaceAll(' « ', ' «\u00a0').replaceAll(' »', '\u00a0»'), path);
  }
});

test('parité compteur serveur / app.js et page = /api/recherche?tout=1 (ordre, libellés, « sur »)', async () => {
  let checked = 0;
  for (const q of ['', 'ban', 'zzz', 'perceuse']) {
    for (const poste of ['', '1', '2', 'non-affecte', 'jamais', '50', 'x']) {
      for (const arrivee of ['', 'aujourdhui', '7j', 'plus-7j', 'plus-30j']) {
        for (const puce of ['', 'avec', 'sans']) {
          for (const tri of ['', 'tri=emplacement&ordre=desc', 'tri=depuis']) {
            const params = new URLSearchParams();
            if (q) params.set('q', q);
            if (poste) params.set('poste', poste);
            if (arrivee) params.set('arrivee', arrivee);
            if (puce) params.set('puce', puce);
            const qs = [params.toString(), tri].filter(Boolean).join('&');
            const [page, api] = await Promise.all([get(`/inventaire?${qs}`), get(`/api/recherche?tout=1&${qs}`)]);
            assert.equal(page.status, 200, qs);
            assert.equal(api.status, 200, qs);
            const data = JSON.parse(api.body);
            const shown = rows(page.body);
            assert.deepEqual(data.resultats.map((r) => r.id), shown.map((r) => r.id), `ordre ${qs}`);
            assert.deepEqual(data.resultats.map((r) => r.emplacement.libelle), shown.map((r) => r.place), `libellés ${qs}`);
            assert.equal(data.total, shown.length, `total ${qs}`);
            const filtered = /poste=(1|2|non-affecte|jamais)|arrivee=|puce=/.test(qs);
            assert.equal(Object.hasOwn(data, 'sur'), filtered, `sur ${qs}`);
            assert.equal(counter(page.body), jsInventoryCount(q, data.total, data.sur), `compteur ${qs}`);
            checked++;
          }
        }
      }
    }
  }
  assert.equal(checked, 4 * 7 * 5 * 3 * 3);
});

// ---------------------------------------------------------------- libellés, option conditionnelle

test('filtres : libellés, option « Lecteur non affecté » seulement si utile', async () => {
  const page = (await get('/inventaire')).body;
  assert.match(page, /<option value="">Tous les emplacements<\/option>/);
  assert.match(page, /<option value="7j">Moins de 7 jours<\/option>/);
  assert.match(page, /<option value="non-affecte">Lecteur non affecté<\/option>/);
  assert.doesNotMatch(page, /Fantôme<\/option>/); // poste supprimé : pas proposé
  // Aucun résultat de la recherche n'est dans ce cas : option absente…
  assert.doesNotMatch((await get('/inventaire?q=banane')).body, /value="non-affecte"/);
  // … sauf si elle est déjà choisie (sinon le choix actif disparaîtrait de la liste).
  const chosen = (await get('/inventaire?q=banane&poste=non-affecte')).body;
  assert.match(chosen, /<option value="non-affecte" selected>Lecteur non affecté<\/option>/);
  assert.match(chosen, /Aucun objet ne correspond à ces filtres/);
  // Chevron de tri : actif sur « Objet » par défaut, atténué ailleurs, décoratif.
  assert.match(page, /aria-sort="ascending"><a class="tri"[^>]*>Objet<span class="visuellement-cache">, trier de z à a<\/span><span class="tri-icone tri-icone--asc"><svg class="ic" aria-hidden="true">/);
  assert.equal((page.match(/tri-icone--aucun/g) ?? []).length, 2);
});

// ---------------------------------------------------------------- tri par emplacement

test('tri par emplacement : postes nommés, puis non affecté, poste supprimé, jamais localisé', async () => {
  const asc = rows((await get('/inventaire?tri=emplacement&ordre=asc')).body);
  assert.deepEqual(asc.map((r) => r.id), [1, 5, 3, 4, 2]);
  assert.deepEqual(asc.map((r) => r.place), ['Atelier', 'Banc', 'lecteur non affecté', 'poste supprimé', 'jamais localisé']);
  const desc = rows((await get('/inventaire?tri=emplacement&ordre=desc')).body);
  assert.deepEqual(desc.map((r) => r.id), [5, 1, 3, 4, 2]);
  // Tri par date : jamais localisé en fin dans les deux ordres.
  assert.deepEqual(rows((await get('/inventaire?tri=depuis&ordre=desc')).body).map((r) => r.id), [1, 3, 4, 5, 2]);
  assert.deepEqual(rows((await get('/inventaire?tri=depuis&ordre=asc')).body).map((r) => r.id), [5, 4, 3, 1, 2]);
  // Fiche d'un objet au poste supprimé : affichable.
  const item = await get('/items/4');
  assert.equal(item.status, 200);
  assert.match(item.body, /poste supprimé/);
});

// ---------------------------------------------------------------- puces : heure aux secondes

/** Carte d'une puce sur /chips (texte lisible). */
const chipCard = (page, uid) => text(page.match(new RegExp(`<li class="encart puce-carte" data-uid="${uid}"[\\s\\S]*?</li>`))?.[0] ?? '');

test('puces inconnues au même poste dans la même minute : heure aux secondes, cartes distinctes', async () => {
  const page = (await get('/chips')).body;
  const one = chipCard(page, C1);
  const two = chipCard(page, C2);
  assert.ok(one.includes(`à ${formatTimeSeconds(iso(MINUTE + 10_000))}`), one);
  assert.ok(two.includes(`à ${formatTimeSeconds(iso(MINUTE + 40_000))}`), two);
  assert.notEqual(one, two);
  // Témoin (même poste, autre minute) : ancienneté, pas d'heure aux secondes.
  assert.doesNotMatch(chipCard(page, C3), /à \d\d:\d\d:\d\d/);
  // Ordre et résumé : la plus récente en premier.
  const order = [...page.matchAll(/data-uid="([0-9A-F]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order.slice(0, 2), [C2, C1]);
  assert.match(page, /<p class="resultats" id="puces-resume">5 nouvelles puces · la plus récente en premier<\/p>/);
  // Aucun numéro de puce affiché.
  for (const uid of [C1, C2, C3]) assert.equal(text(page).includes(uid.match(/../g).join(' ')), false, uid);
  // Même règle sur « Donner une puce » et dans « À traiter » de l'accueil.
  const give = (await get('/items/2/puce')).body;
  assert.match(give, /la plus récente en premier/);
  assert.ok(text(give).includes(`à ${formatTimeSeconds(iso(MINUTE + 10_000))}`));
  assert.ok(text(give).includes(`à ${formatTimeSeconds(iso(MINUTE + 40_000))}`));
  const home = (await get('/')).body;
  assert.ok(text(home).includes(`à ${formatTimeSeconds(iso(MINUTE + 40_000))}`));
});

// Non-régression (écart signalé par le testeur le 2026-11-30) : l'ambiguïté doit porter sur le
// libellé affiché (ancienneté « il y a 2 h », qui regroupe large), pas seulement sur la minute.
// Deux puces au même poste, à 30 min d'écart, il y a plus de 2 h : cartes distinctes.
test('puces au même poste, même ancienneté affichée (« il y a 2 h ») : cartes distinctes', {
  skip: new Date(NOW - 160 * 60_000).getDate() !== new Date(NOW).getDate() ? 'trop près de minuit' : false,
}, async () => {
  const page = (await get('/chips')).body;
  assert.notEqual(chipCard(page, C4), chipCard(page, C5));
});

// ---------------------------------------------------------------- lecteurs

test('lecteurs : numéro retiré des listes, « puce inconnue » mène à l\'association', async () => {
  const list = (await get('/readers')).body;
  assert.doesNotMatch(list, /numero-boitier|numero-secondaire|N°&nbsp;boîtier/);
  assert.doesNotMatch((await get('/stations/2')).body, /numero-secondaire/);
  const reader = (await get('/readers/2')).body;
  for (const uid of [C1, C2, C3]) {
    assert.ok(reader.includes(`<a class="lien-simple" href="/chips/${uid}/associate">puce inconnue</a>`), uid);
  }
  assert.equal((await get(`/chips/${C1}/associate`)).status, 200);
  // Un objet connu reste un lien vers sa fiche.
  assert.match(reader, /<a class="lien-simple" href="\/items\/5">Zèbre<\/a>/);
});

// ---------------------------------------------------------------- robustesse

test('paramètres hostiles : jamais de 500, page et API', async () => {
  const hostile = ['poste=0', 'poste=-1', 'poste=1e3', 'poste=99999999999999999999', 'poste=1&poste=2', 'tri=__proto__',
    'tri=constructor&ordre=toString', 'tri=hasOwnProperty', 'ordre=desc', 'arrivee=%00', 'puce%5B%5D=avec', `q=${'a'.repeat(3000)}`,
    'q=%E9', 'poste=%F0%9F%98%80', 'tri=objet&tri=depuis', 'arrivee=__proto__&puce=toString'];
  for (const qs of hostile) {
    const [page, api] = await Promise.all([get(`/inventaire?${qs}`), get(`/api/recherche?tout=1&${qs}`)]);
    assert.ok(page.status < 500, `${qs} : page ${page.status}`);
    assert.ok(api.status < 500, `${qs} : API ${api.status}`);
  }
});
