// Remplit la base de DÉMONSTRATION (dev/demo) avec un jeu de données réaliste, pour montrer
// MetroTrack à quelqu'un : un site nommé, sept postes avec leurs lecteurs, une vingtaine
// d'objets, deux semaines d'historique de passages, quelques modifications à la main,
// une correction de localisation et deux puces inconnues à associer.
//
// Usage (serveur de démo lancé ou non) :
//   node tools/demo-scenario.mjs [--db dev/demo/data/demo.db]
//
// Garde-fous :
// - refuse toute base hors du dossier dev/ du dépôt : ne peut pas toucher une vraie installation ;
// - copie la base avant modification (dev/demo/data/demo-avant-scenario-<date>.db) ;
// - ne s'applique qu'une fois (refus si le poste « Magasin » existe déjà).
// Les données passent par les fonctions métier du serveur (fiches, postes, lecteurs, trames
// chiffrées reçues par ingestFrame, corrections) : journal et historique ont exactement la
// forme produite par l'application. Les clés des lecteurs ne sont jamais affichées.

import { copyFileSync, existsSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../server/db.js';
import { encodeFrame } from '../server/protocol.js';
import { ingestFrame } from '../server/ingest.js';
import { createItem, updateItem, correctLocation } from '../server/items.js';
import { createStation, updateStation } from '../server/stations.js';
import { createReader, renameReader, assignReader } from '../server/readers.js';
import { createItemForChip } from '../server/chips.js';
import { setSiteName } from '../server/settings.js';

const ROOT = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: { db: { type: 'string', default: 'dev/demo/data/demo.db' }, installation: { type: 'boolean', default: false } },
  strict: true,
});
// --installation : la base de MetroTrack installé sur ce PC (%LOCALAPPDATA%\MetroTrack), à la
// demande explicite de l'utilisateur, pour présenter le logiciel depuis son icône du Bureau.
// Sinon, seule une base sous dev/ est acceptée.
let dbPath;
if (values.installation) {
  if (!process.env.LOCALAPPDATA) { console.error('erreur : LOCALAPPDATA non défini.'); process.exit(2); }
  dbPath = join(process.env.LOCALAPPDATA, 'MetroTrack', 'metrotrack.db');
  if (!existsSync(dbPath)) { console.error(`erreur : aucune installation trouvée (${dbPath}).`); process.exit(2); }
} else {
  dbPath = resolve(ROOT, values.db);
  const rel = relative(join(ROOT, 'dev'), dbPath);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    console.error('erreur : seule une base sous le dossier dev/ du dépôt est acceptée (ou --installation).');
    process.exit(2);
  }
}

// Pseudo-aléatoire reproductible : même scénario à chaque exécution sur une base neuve.
let seed = 20261130;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (list) => list[Math.floor(rand() * list.length)];

const db = openDb(dbPath);
if (db.prepare("SELECT 1 FROM stations WHERE name = 'Magasin'").get()) {
  console.error('Le scénario de démonstration est déjà appliqué à cette base (poste « Magasin » présent). Rien n\'a été modifié.');
  process.exit(1);
}
const user = db.prepare("SELECT id FROM users WHERE username = 'demo'").get() ?? db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
if (!user) { console.error('erreur : aucun compte dans cette base.'); process.exit(1); }
const U = user.id;

const backup = dbPath.replace(/\.db$/, '') + `-avant-scenario-${new Date().toISOString().slice(0, 10)}.db`;
db.exec('PRAGMA wal_checkpoint(FULL)');
copyFileSync(dbPath, backup);
console.log(`copie de sécurité : ${backup}`);

// Heure locale de Paris → ISO UTC (novembre : UTC+1).
const at = (day, hh, mm, ss = 0) => new Date(Date.UTC(2026, 10, day, hh - 1, mm, ss, Math.floor(rand() * 1000))).toISOString();

// ---------- 1. Site, postes, lecteurs (dimanche 15 novembre) ----------
// Le nom du site n'est donné que s'il n'a pas déjà été choisi (assistant de premier lancement).
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'site_name'").get()) {
  setSiteName(db, U, "Laboratoire d'essais — site de démonstration", at(15, 10, 0));
}

// Postes de la démo. Un poste qui porte déjà ce nom est repris ; sinon un poste existant au nom
// libre (ex. « Poste 1 », poste d'essai) est renommé ; sinon le poste est créé.
const TARGETS = [
  ['magasin', 'Magasin', 'Stockage et prêt du matériel. Tout objet qui sort ou rentre passe ici.'],
  ['banc', 'Banc électrique', 'Banc de mesure électrique, câblage et mise sous tension.'],
  ['atelier', 'Atelier mécanique', 'Établi et outillage de serrage.'],
  ['blanche', 'Salle blanche', 'Accès en tenue, matériel nettoyé.'],
  ['quai', "Quai d'expédition", 'Départs et retours de chantier. Un objet scanné ici est parti chez un client.'],
  ['bureau', "Bureau d'études", 'Préparation des essais et dépouillement.'],
  ['climat', "Zone d'essais climatiques", 'Enceintes climatiques et essais longue durée.'],
];
const stations = db.prepare('SELECT id, name FROM stations ORDER BY id').all();
const targetNames = new Set(TARGETS.map((t) => t[1]));
const spare = stations.filter((r) => !targetNames.has(r.name));
const S = {};
TARGETS.forEach(([k, name, description], i) => {
  const time = at(15, 10, 5 + i);
  const same = stations.find((r) => r.name === name);
  if (same) S[k] = same.id;
  else if (spare.length) { const r = spare.shift(); updateStation(db, U, r.id, { name, description }, time); S[k] = r.id; }
  else S[k] = Number(createStation(db, U, { name, description }, time).id);
});

// Lecteurs : un par poste. Un lecteur déjà affecté à un poste de la démo est gardé ; un
// lecteur non affecté (ou affecté à un poste hors démo) va à un poste qui n'en a pas ; les
// postes restants reçoivent un lecteur neuf (clé générée par le serveur, jamais affichée).
const readerOf = {};
const existing = db.prepare('SELECT id, station_id FROM readers WHERE active = 1 ORDER BY id').all();
for (const r of existing) {
  const key = Object.keys(S).find((k) => S[k] === r.station_id);
  if (key && !readerOf[key]) { readerOf[key] = r.id; r.used = true; }
}
for (const r of existing.filter((x) => !x.used)) {
  const free = Object.keys(S).find((k) => !readerOf[k]);
  if (!free) break;
  assignReader(db, U, r.id, S[free], at(15, 10, 12));
  readerOf[free] = r.id;
}
for (const k of Object.keys(S)) {
  if (!readerOf[k]) {
    const created = createReader(db, U, S[k], at(15, 10, 14));
    created.key.fill(0); // clé non utilisée ici : la trame relit la clé en base
    readerOf[k] = created.id;
  }
}
const readerNames = {
  magasin: 'Entrée du magasin', banc: 'Banc électrique — côté porte', atelier: 'Atelier — établi 1',
  blanche: 'Sas de la salle blanche', quai: 'Quai — porte sectionnelle', bureau: "Bureau d'études", climat: 'Enceintes climatiques',
};
for (const [k, name] of Object.entries(readerNames)) renameReader(db, U, readerOf[k], name, at(15, 10, 20));

// ---------- 2. Passages (trames chiffrées, comme un vrai boîtier) ----------
const keyOf = (readerId) => db.prepare('SELECT aead_key FROM readers WHERE id = ?').get(readerId).aead_key;
const nextCounter = (readerId) => db.prepare('SELECT COALESCE(MAX(counter), 0) + 1 AS c FROM scans WHERE reader_id = ?').get(readerId).c;
const where = new Map(); // uid → poste (clé de S)
function scan(uid, stationKey, time) {
  const readerId = readerOf[stationKey];
  const frame = encodeFrame({ readerId, counter: nextCounter(readerId), uid: Buffer.from(uid, 'hex'), key: keyOf(readerId) });
  const out = ingestFrame(db, frame, time);
  if (!out.ok) throw new Error(`trame refusée (${out.reason})`);
  where.set(uid, stationKey);
}

// UID de 7 octets (04 + 6 octets), reproductibles et distincts des puces déjà connues.
const known = new Set(db.prepare('SELECT uid_nfc FROM items WHERE uid_nfc IS NOT NULL UNION SELECT uid_nfc FROM scans').all().map((r) => r.uid_nfc));
function newUid() {
  for (;;) {
    const uid = '04' + Array.from({ length: 6 }, () => Math.floor(rand() * 256).toString(16).padStart(2, '0')).join('').toUpperCase();
    if (!known.has(uid)) { known.add(uid); return uid; }
  }
}

// ---------- 3. Arrivée du matériel (16-18 novembre) ----------
const P = (o) => Object.entries(o);
const catalogue = [
  ['Multimètre démo', [], ''],
  ['Oscilloscope Tektronix MDO34', P({ Marque: 'Tektronix', Modèle: 'MDO34', 'N° de série': 'C012345', Bande: '200 MHz' }), 'Sondes rangées dans la sacoche grise.\nNe pas débrancher pendant une acquisition longue.'],
  ['Pied à coulisse numérique 150 mm', P({ Marque: 'Mitutoyo', Résolution: '0,01 mm' }), 'Pile CR2032 remplacée en octobre.'],
  ['Caméra thermique FLIR E8', P({ Marque: 'FLIR', Modèle: 'E8-XT' }), ''],
  ['Analyseur de spectre R&S FPC1500', P({ Marque: 'Rohde & Schwarz', Modèle: 'FPC1500', 'N° de série': '101842', Gamme: '5 kHz – 3 GHz' }), 'Toujours transporter dans la caisse Peli.'],
  ['Générateur de fonctions Keysight 33500B', P({ Marque: 'Keysight', Modèle: '33522B', Voies: '2' }), ''],
  ['Pince ampèremétrique Fluke 376 FC', P({ Marque: 'Fluke', Modèle: '376 FC', Calibre: '1000 A AC/DC' }), 'Sonde iFlex rangée dans la housse.'],
  ["Mégohmmètre Chauvin Arnoux C.A 6522", P({ Marque: 'Chauvin Arnoux', Modèle: 'C.A 6522', Tension: '50 à 1000 V' }), ''],
  ['Station de soudage Weller WT1014', P({ Marque: 'Weller', Modèle: 'WT1014', Puissance: '150 W' }), 'Pannes de rechange dans le tiroir du dessous.'],
  ['Microscope numérique Keyence VHX-7000', P({ Marque: 'Keyence', Modèle: 'VHX-7000', Objectif: 'ZS-200' }), 'Ne quitte pas la salle blanche.'],
  ['Perceuse-visseuse Makita DDF484', P({ Marque: 'Makita', Modèle: 'DDF484', Batterie: '18 V – 5 Ah' }), ''],
  ['Clé à chocs Milwaukee M18 FIW2F12', P({ Marque: 'Milwaukee', Couple: '339 N·m' }), ''],
  ['Niveau laser Bosch GLL 3-80', P({ Marque: 'Bosch', Modèle: 'GLL 3-80 CG', Portée: '30 m' }), 'Trépied dans le placard du bureau.'],
  ['PC portable durci Dell Latitude 5430', P({ Marque: 'Dell', Modèle: 'Latitude 5430 Rugged', 'Nom réseau': 'LAB-PC-07' }), 'Logiciels d\'acquisition installés.'],
  ["Tablette d'atelier Galaxy Tab Active4 Pro", P({ Marque: 'Samsung', Modèle: 'Tab Active4 Pro' }), ''],
  ['Enregistreur température/humidité HOBO MX1101', P({ Marque: 'Onset', Modèle: 'MX1101' }), 'Appairé avec la tablette d\'atelier.'],
  ['Sonomètre B&K 2245', P({ Marque: 'Brüel & Kjær', Modèle: '2245', Classe: '1' }), 'Boule anti-vent dans la mallette.'],
  ['Endoscope d\'inspection Olympus IPLEX', P({ Marque: 'Olympus', Modèle: 'IPLEX GAir', Longueur: '3,5 m' }), ''],
  ['Caisse de transport Peli 1610', P({ Marque: 'Peli', Couleur: 'Noire', Contenu: 'Analyseur de spectre + câbles' }), ''],
  ['Valise électricien Facom', P({ Marque: 'Facom', Contenu: 'Tournevis isolés, pinces, testeur VAT' }), 'Vérifier qu\'il ne manque rien au retour.'],
  ['Alimentation programmable Keysight E36313A', P({ Marque: 'Keysight', Modèle: 'E36313A', Sorties: '3' }), ''],
  ['Caméra rapide Phantom Miro C321', P({ Marque: 'Vision Research', Modèle: 'Miro C321', 'Images/s': '1 480' }), 'Batteries à recharger après chaque essai.'],
];
const items = []; // {id, uid, name}
let day = 16, minute = 8 * 60 + 30;
const existingNames = new Set(db.prepare('SELECT name FROM items').all().map((r) => r.name));
for (const [name, properties, notes] of catalogue) {
  if (existingNames.has(name)) continue; // déjà présent (base de démo d'origine)
  if (minute > 17 * 60) { day++; minute = 8 * 60 + 30; }
  const uid = newUid();
  scan(uid, 'magasin', at(day, Math.floor(minute / 60), minute % 60));           // puce posée puis scannée : puce inconnue
  const created = createItemForChip(db, U, uid, { name, notes, properties }, at(day, Math.floor(minute / 60), (minute % 60) + 2)); // fiche créée depuis la puce
  if (!created?.id) throw new Error(`fiche non créée pour ${name}`);
  items.push({ id: Number(created.id), uid, name });
  minute += 20 + Math.floor(rand() * 25);
}
// Objet enregistré sans puce (puce à poser) : montre ce cas à l'écran.
for (const [name, notes, properties] of [['Alimentation de laboratoire 30 V / 5 A', 'Puce NFC à poser.', P({ Marque: 'Rohde & Schwarz', Modèle: 'HMC8041' })], ['Clé dynamométrique 5–60 N·m', '', []]]) {
  if (!existingNames.has(name)) createItem(db, U, { name, notes, properties }, at(18, 11, 30));
}
createItem(db, U, { name: 'Escabeau 3 marches', notes: 'Puce NFC à commander.', properties: P({ Marque: 'Hailo' }) }, at(18, 11, 40));

// Objets déjà présents dans la démo, avec puce : ils participent aux mouvements.
const previous = db.prepare('SELECT id, uid_nfc AS uid, name FROM items WHERE uid_nfc IS NOT NULL').all()
  .filter((r) => !items.some((i) => i.id === r.id));
for (const p of previous) items.push({ id: p.id, uid: p.uid, name: p.name });

// ---------- 4. La vie du labo : mouvements des jours ouvrés (17-27 novembre) ----------
const byName = (start) => items.find((i) => i.name.startsWith(start));
const microscope = byName('Microscope'), analyseur = byName('Analyseur'), peli = byName('Caisse de transport');
const niveau = byName('Niveau laser'), multimetre = items.find((i) => i.name === 'Multimètre démo');
scan(microscope.uid, 'blanche', at(18, 14, 5)); // installé en salle blanche, n'en bouge plus

const workStations = ['banc', 'banc', 'banc', 'atelier', 'atelier', 'bureau', 'climat', 'blanche', 'quai'];
const pinned = new Set([microscope.uid]);
const workdays = [17, 18, 19, 20, 23, 24, 25, 26, 27];
for (const d of workdays) {
  if (d === 24) { // départ en chantier : analyseur + sa caisse, ils ne sont pas revenus
    scan(peli.uid, 'quai', at(24, 9, 12)); scan(analyseur.uid, 'quai', at(24, 9, 13));
    pinned.add(peli.uid); pinned.add(analyseur.uid);
  }
  const movers = items.filter((i) => !pinned.has(i.uid));
  const count = 5 + Math.floor(rand() * 5);
  const outings = [];
  for (let n = 0; n < count; n++) {
    const item = pick(movers);
    if (outings.some((o) => o.item === item)) continue;
    let dest = pick(workStations);
    if (dest === where.get(item.uid)) dest = 'banc' === dest ? 'atelier' : 'banc';
    const startMin = 8 * 60 + 10 + Math.floor(rand() * 5 * 60);
    outings.push({ item, dest, startMin, back: rand() < 0.65 ? startMin + 60 + Math.floor(rand() * 180) : null });
  }
  const events = [];
  for (const o of outings) {
    events.push({ min: o.startMin, uid: o.item.uid, station: o.dest });
    if (o.back !== null && o.back < 17 * 60 + 45) events.push({ min: o.back, uid: o.item.uid, station: 'magasin' });
  }
  events.sort((a, b) => a.min - b.min);
  for (const e of events) scan(e.uid, e.station, at(d, Math.floor(e.min / 60), e.min % 60, Math.floor(rand() * 60)));
}

// ---------- 5. Retouches à la main ----------
if (multimetre) {
  updateItem(db, U, multimetre.id, {
    name: 'Multimètre Fluke 87V',
    notes: 'Cordons de mesure dans la pochette avant.',
    properties: P({ Marque: 'Fluke', Modèle: '87V', 'N° de série': '4417021' }),
  }, at(20, 9, 47));
}
// Le niveau laser a été retrouvé au bureau d'études sans y avoir été scanné : correction manuelle.
scan(niveau.uid, 'atelier', at(27, 16, 20));
correctLocation(db, U, niveau.id, S.bureau, at(27, 17, 52));
// Vendredi soir : deux puces neuves scannées, pas encore associées à une fiche.
scan(newUid(), 'atelier', at(27, 16, 41, 12));
scan(newUid(), 'banc', at(27, 17, 3, 40));

db.exec('PRAGMA wal_checkpoint(PASSIVE)');
const n = (sql) => db.prepare(sql).get().n;
console.log(`scénario appliqué : ${n('SELECT count(*) n FROM stations')} postes, ${n('SELECT count(*) n FROM readers WHERE active = 1')} lecteurs, ${n('SELECT count(*) n FROM items')} objets, ${n('SELECT count(*) n FROM scans')} passages enregistrés.`);
db.close();
