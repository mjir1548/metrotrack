// Ajoute la caractéristique « Type » aux objets de la démonstration (une seule fois par objet :
// une fiche qui a déjà un Type n'est pas touchée). Passe par updateItem : chaque ajout est journalisé.
// Usage :
//   node tools/demo-types.mjs [--db dev/demo/data/demo.db]
//   node tools/demo-types.mjs --installation      MetroTrack installé (%LOCALAPPDATA%\MetroTrack)
// Comme demo-scenario.mjs : refuse toute base hors de dev/ sauf --installation explicite.

import { existsSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../server/db.js';
import { updateItem, keyFold } from '../server/items.js';

const ROOT = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: { db: { type: 'string', default: 'dev/demo/data/demo.db' }, installation: { type: 'boolean', default: false } },
  strict: true,
});
let dbPath;
if (values.installation) {
  dbPath = join(process.env.LOCALAPPDATA ?? '', 'MetroTrack', 'metrotrack.db');
  if (!existsSync(dbPath)) { console.error(`erreur : aucune installation trouvée (${dbPath}).`); process.exit(2); }
} else {
  dbPath = resolve(ROOT, values.db);
  const rel = relative(join(ROOT, 'dev'), dbPath);
  if (rel.startsWith('..') || isAbsolute(rel)) { console.error('erreur : seule une base sous dev/ est acceptée (ou --installation).'); process.exit(2); }
}

// Début du nom de l'objet → type.
const TYPES = [
  ['Multimètre', 'Mesure électrique'], ['Oscilloscope', 'Mesure électrique'], ['Pince ampèremétrique', 'Mesure électrique'],
  ['Mégohmmètre', 'Mesure électrique'], ['Analyseur de spectre', 'Mesure électrique'], ['Générateur de fonctions', 'Mesure électrique'],
  ['Alimentation', 'Mesure électrique'],
  ['Pied à coulisse', 'Mesure mécanique'], ['Niveau laser', 'Mesure mécanique'],
  ['Caméra', 'Imagerie et inspection'], ['Microscope', 'Imagerie et inspection'], ['Endoscope', 'Imagerie et inspection'],
  ['Perceuse', 'Outillage'], ['Clé', 'Outillage'], ['Station de soudage', 'Outillage'], ['Valise', 'Outillage'], ['Escabeau', 'Outillage'],
  ['PC portable', 'Informatique'], ['Tablette', 'Informatique'],
  ['Enregistreur', 'Capteurs et enregistreurs'], ['Sonomètre', 'Capteurs et enregistreurs'],
  ['Caisse de transport', 'Transport'],
];

const db = openDb(dbPath);
const user = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
if (!user) { console.error('erreur : aucun compte.'); process.exit(1); }
let changed = 0;
for (const item of db.prepare('SELECT id, name, notes, properties FROM items').all()) {
  const type = TYPES.find(([start]) => item.name.startsWith(start))?.[1];
  if (!type) continue;
  const pairs = Object.entries(JSON.parse(item.properties)).map(([k, v]) => [k, String(v)]);
  if (pairs.some(([k]) => ['type', 'categorie', 'catégorie'].includes(keyFold(k)))) continue;
  updateItem(db, user.id, item.id, { name: item.name, notes: item.notes, properties: [['Type', type], ...pairs] });
  changed++;
}
console.log(`Type ajouté à ${changed} objet(s).`);
db.close();
