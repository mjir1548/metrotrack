// Fait « vivre » la démonstration : simule des boîtiers qui scannent des objets, en envoyant
// de vraies trames chiffrées (protocole v0) au serveur de démo, comme le ferait le matériel.
// L'écran MetroTrack se met à jour en direct (accueil, fiches, postes).
//
// Usage :
//   node tools/demo-direct.mjs                 mode présentation : Entrée = un passage
//   node tools/demo-direct.mjs --auto 10       un passage toutes les 10 secondes
// En mode présentation :
//   Entrée   un objet passe à un poste (sortie du magasin, ou retour au magasin)
//   i        une puce neuve, inconnue, est scannée (pour montrer l'association)
//   q        quitter
// Options : --db (défaut dev/demo/data/demo.db), --url (défaut https://127.0.0.1:18443/api/frames),
//           --ca (défaut dev/demo/tls/ca.crt).
//
// Garde-fous : base acceptée uniquement sous dev/ (démonstration) et ouverte en LECTURE seule
// (les clés des lecteurs y sont lues en mémoire, jamais affichées ni écrites) ; le serveur
// reçoit les trames par HTTPS avec vérification du certificat (comme tools/simulateur.js).

import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { emitKeypressEvents } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { encodeFrame } from '../server/protocol.js';

const ROOT = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    db: { type: 'string', default: 'dev/demo/data/demo.db' },
    url: { type: 'string', default: 'https://127.0.0.1:18443/api/frames' },
    ca: { type: 'string', default: 'dev/demo/tls/ca.crt' },
    auto: { type: 'string' },
    installation: { type: 'boolean', default: false },
  },
  strict: true,
});
// --installation : vise MetroTrack installé sur ce PC (dossier %LOCALAPPDATA%/MetroTrack) :
// base, autorité de certification et port de son config.json (lus, jamais affichés).
let dbPath, caPath, url = values.url;
if (values.installation) {
  const dir = join(process.env.LOCALAPPDATA ?? '', 'MetroTrack');
  dbPath = join(dir, 'metrotrack.db');
  caPath = join(dir, 'tls', 'ca.crt');
  const { port } = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
  url = `https://127.0.0.1:${Number(port)}/api/frames`;
} else {
  dbPath = resolve(ROOT, values.db);
  caPath = resolve(ROOT, values.ca);
  const rel = relative(join(ROOT, 'dev'), dbPath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    console.error('erreur : seule une base sous le dossier dev/ du dépôt est acceptée (ou --installation).');
    process.exit(2);
  }
}
const ca = readFileSync(caPath);
const db = new DatabaseSync(dbPath, { readOnly: true });
db.exec('PRAGMA busy_timeout = 5000');

const readers = () => db.prepare(
  `SELECT r.id, r.aead_key AS key, s.id AS station_id, s.name AS station
     FROM readers r JOIN stations s ON s.id = r.station_id WHERE r.active = 1`).all();
const items = () => db.prepare(
  `SELECT i.name, i.uid_nfc AS uid, l.station_id FROM items i
     LEFT JOIN item_locations l ON l.item_id = i.id WHERE i.uid_nfc IS NOT NULL`).all();
const nextCounter = (readerId) => db.prepare('SELECT COALESCE(MAX(counter), 0) + 1 AS c FROM scans WHERE reader_id = ?').get(readerId).c;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

function send(frame) {
  return new Promise((resolveSend, reject) => {
    const req = request(url, { method: 'POST', ca, headers: { 'content-type': 'application/octet-stream', 'content-length': frame.length } }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode === 204 ? resolveSend() : reject(new Error(`le serveur a répondu ${res.statusCode}`))));
    });
    req.on('error', reject);
    req.end(frame);
  });
}

async function pass(uid, reader) {
  const frame = encodeFrame({ readerId: reader.id, counter: nextCounter(reader.id), uid: Buffer.from(uid, 'hex'), key: reader.key });
  await send(frame);
}

// Un mouvement plausible : un objet au magasin part vers un poste de travail, ou un objet
// sorti revient au magasin. Les objets « en chantier » (quai) et la salle blanche bougent peu.
async function movement() {
  const rs = readers();
  const magasin = rs.find((r) => r.station === 'Magasin') ?? rs[0];
  const work = rs.filter((r) => r !== magasin && !/quai/i.test(r.station));
  const all = items().filter((i) => !/Microscope|Analyseur|Caisse de transport/.test(i.name));
  const atMagasin = all.filter((i) => i.station_id === magasin.station_id);
  const out = all.filter((i) => i.station_id !== magasin.station_id);
  let item, reader;
  if (out.length && (Math.random() < 0.45 || !atMagasin.length)) { item = pick(out); reader = magasin; }
  else { item = pick(atMagasin.length ? atMagasin : all); reader = pick(work.filter((r) => r.station_id !== item.station_id)); }
  await pass(item.uid, reader);
  console.log(`${time()}  ${item.name}  →  ${reader.station}`);
}

async function unknownChip() {
  const reader = pick(readers());
  const uid = '04' + randomBytes(6).toString('hex').toUpperCase();
  await pass(uid, reader);
  console.log(`${time()}  puce inconnue ${uid}  →  ${reader.station}  (à associer dans « Puces inconnues »)`);
}

const time = () => new Date().toLocaleTimeString('fr-FR');
const safely = (fn) => fn().catch((err) => console.error(`échec : ${err.message} (le serveur de démo est-il lancé ? node tools/lanceur.mjs)`));

if (values.auto !== undefined) {
  const seconds = Number(values.auto);
  if (!(seconds >= 2)) { console.error('erreur : --auto attend un nombre de secondes (2 au minimum)'); process.exit(2); }
  console.log(`Un passage toutes les ${seconds} s. Ctrl+C pour arrêter.`);
  await safely(movement);
  setInterval(() => safely(rand() < 0.1 ? unknownChip : movement), seconds * 1000);
} else {
  console.log('Démo en direct : Entrée = un objet passe à un poste · i = puce inconnue · q = quitter');
  emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  let busy = false;
  process.stdin.on('keypress', async (str, key) => {
    if (key?.name === 'q' || (key?.ctrl && key?.name === 'c')) { db.close(); process.exit(0); }
    if (busy) return;
    busy = true;
    if (key?.name === 'return' || key?.name === 'enter') await safely(movement);
    else if (key?.name === 'i') await safely(unknownChip);
    busy = false;
  });
}
function rand() { return Math.random(); }
