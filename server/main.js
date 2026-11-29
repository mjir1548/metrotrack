// Point d'entrée en ligne de commande.
//   node server/main.js serve     démarre le serveur HTTPS (TLS obligatoire)
//   node server/main.js app       mode application installée (U8) : prépare le dossier de données
//                                 (%LOCALAPPDATA%\MetroTrack ou METROTRACK_DATA : config, certificats),
//                                 démarre le serveur et fait une sauvegarde quotidienne de la base
//   node server/main.js dev-seed  crée des données de démonstration (base vide uniquement)
//   node server/main.js user-add <identifiant>
//                                 crée un compte ; le mot de passe est lu au terminal, sans écho
//                                 (jamais en argument : il resterait dans l'historique du shell
//                                 et serait visible dans la liste des processus)
// Configuration : config.json à la racine du projet, ou chemin donné par METROTRACK_CONFIG
// (commande app : config.json du dossier de données, voir server/application.js).

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openDb } from './db.js';
import { createFrameServer } from './http.js';
import { hashPassword, passwordPolicyError, MAX_PASSWORD_BYTES, USERNAME_FORMAT } from './password.js';
import { hasUsers } from './accounts.js';
import { newSetupCode, SETUP_CODE_FILE } from './installation.js';
import { dataDirectory, prepareDataDir, preferredPortsFromEnv, startBackups, BACKUP_DIR } from './application.js';

const PROJECT_ROOT = resolve(import.meta.dirname, '..');

function loadConfig(configPath = resolve(process.env.METROTRACK_CONFIG ?? join(PROJECT_ROOT, 'config.json'))) {
  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`lecture de la configuration ${configPath} impossible : ${err.message}`);
  }
  if (typeof config.dbPath !== 'string' || config.dbPath === '') throw new Error('config : dbPath manquant');
  // Chemins relatifs (dbPath, tls.*) = relatifs au dossier du fichier de configuration.
  const configDir = dirname(configPath);
  return { ...config, configDir, dbPath: resolve(configDir, config.dbPath) };
}

function openConfiguredDb(config) {
  mkdirSync(dirname(config.dbPath), { recursive: true });
  return openDb(config.dbPath);
}

// Lit le certificat et la clé TLS ; sans eux le serveur ne démarre pas (aucun repli en clair).
function loadTls(config) {
  const { tls } = config;
  if (typeof tls?.certPath !== 'string' || typeof tls?.keyPath !== 'string') {
    throw new Error('config : tls.certPath et tls.keyPath obligatoires (aucun serveur en clair)');
  }
  const read = (name, path) => {
    const full = resolve(config.configDir, path);
    try {
      return readFileSync(full);
    } catch (err) {
      throw new Error(`config : ${name} illisible (${full}) : ${err.message}`);
    }
  };
  return { cert: read('tls.certPath', tls.certPath), key: read('tls.keyPath', tls.keyPath) };
}

function serve() {
  startServer(loadConfig());
}

// Mode application (U8) : dossier de données préparé au besoin, puis le même serveur que « serve »,
// avec en plus la sauvegarde quotidienne de la base dans <données>/sauvegardes.
async function app() {
  const dir = dataDirectory();
  const configPath = await prepareDataDir(dir, { preferredPorts: preferredPortsFromEnv() });
  // Sauvegardes seulement une fois l'écoute obtenue : un second lancement qui trouve le port
  // occupé s'arrête sans rien toucher.
  startServer(loadConfig(configPath), { onListening: (db) => startBackups(db, join(dir, BACKUP_DIR)) });
}

// Démarre le serveur HTTPS de la configuration donnée. onListening(db) : appelé dès l'écoute.
function startServer(config, { onListening = () => {} } = {}) {
  const { host, port } = config;
  if (typeof host !== 'string' || host === '') throw new Error('config : host manquant');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('config : port invalide');
  const tls = loadTls(config);

  const db = openConfiguredDb(config);
  // Code d'installation (server/installation.js) : seulement s'il n'existe aucun compte. Écrit
  // AVANT l'écoute, pour que le lanceur le trouve dès que le serveur répond ; supprimé dès le
  // premier compte créé, et à tout démarrage où un compte existe (fichier resté d'une installation).
  const codePath = join(config.configDir, SETUP_CODE_FILE);
  const removeCode = () => rmSync(codePath, { force: true });
  let setupCode = null;
  if (hasUsers(db)) {
    removeCode();
  } else {
    setupCode = newSetupCode();
    // Mode 0o600 : lisible par le seul propriétaire (sous Windows, les ACL du dossier s'appliquent).
    writeFileSync(codePath, `${setupCode}\n`, { mode: 0o600 });
    console.log(`MetroTrack n'est pas encore configuré. Code d'installation : ${setupCode} (aussi dans ${codePath}, supprimé après l'installation)`);
  }
  const server = createFrameServer(db, {
    tls,
    setupCode,
    onFirstAccount: () => {
      removeCode();
      console.log('premier compte créé : code d\'installation supprimé');
    },
  });
  // Avant l'écoute (port occupé, adresse invalide...) : arrêt. Après : simple journal,
  // une erreur ponctuelle (ex. EMFILE à l'acceptation) ne doit pas arrêter le serveur.
  let listening = false;
  server.on('error', (err) => {
    if (!listening) {
      console.error(`erreur : écoute impossible sur ${host}:${port} : ${err.message}`);
      process.exit(1);
    }
    console.error(`erreur du serveur : ${err.code ?? err.message}`);
  });
  server.listen(port, host, () => {
    listening = true;
    console.log(`MetroTrack : écoute sur https://${host}:${port} (base ${config.dbPath})`);
    onListening(db);
  });

  const stop = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    server.closeAllConnections();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function devSeed() {
  const config = loadConfig();
  const db = openConfiguredDb(config);
  const { n } = db.prepare(
    `SELECT (SELECT COUNT(*) FROM stations) + (SELECT COUNT(*) FROM readers)
          + (SELECT COUNT(*) FROM items) + (SELECT COUNT(*) FROM scans) AS n`
  ).get();
  if (n > 0) throw new Error('la base contient déjà des données : dev-seed refusé');

  const now = new Date().toISOString();
  // Clé AES-256 issue du CSPRNG du système (OpenSSL). Elle n'est jamais affichée ni
  // journalisée : seulement écrite dans <dossier de la config>/dev/reader-1.key
  // (à la racine du projet avec la config par défaut ; dev/ est ignoré par git).
  const key = randomBytes(32);
  const keyPath = join(config.configDir, 'dev', 'reader-1.key');

  // Atomicité base + fichier : la clé est écrite dans la transaction, juste avant le
  // COMMIT. Tout échec annule la transaction ET supprime le fichier s'il a été créé :
  // ni base semi-initialisée, ni clé orpheline.
  let keyWritten = false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const station = db.prepare('INSERT INTO stations (name, created_at) VALUES (?, ?)').run('Poste 1', now);
    db.prepare('INSERT INTO readers (id, station_id, name, aead_key, created_at) VALUES (1, ?, ?, ?, ?)')
      .run(station.lastInsertRowid, 'Boîtier de démonstration', key, now);
    // « Multimètre démo » (UID 04A1B2C3D4E5F6) et le lecteur 1 : inchangés, le simulateur et
    // les tests en dépendent.
    db.prepare('INSERT INTO items (uid_nfc, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('04A1B2C3D4E5F6', 'Multimètre démo', now, now);
    db.prepare('INSERT INTO stations (name, description, created_at) VALUES (?, ?, ?)')
      .run('Poste 2', 'Banc de mesure électrique', now);
    // Objets de démonstration pour la liste : puces jamais scannées, et objets sans puce.
    // Aucun scan ni aucun compte n'est créé.
    const insertItem = db.prepare(
      'INSERT INTO items (uid_nfc, name, properties, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const [uid, name, properties, notes] of DEMO_ITEMS) {
      insertItem.run(uid, name, JSON.stringify(properties), notes, now, now);
    }
    mkdirSync(dirname(keyPath), { recursive: true });
    // flag 'wx' : ne jamais écraser une clé existante. Mode 0o600 : lisible par le
    // seul propriétaire (sans effet réel sous Windows, où les ACL s'appliquent).
    writeFileSync(keyPath, key.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
    keyWritten = true;
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    if (keyWritten) rmSync(keyPath, { force: true });
    throw err;
  } finally {
    db.close();
  }
  console.log(`dev-seed : poste "Poste 1", lecteur 1 (clé dans ${keyPath}), objet "Multimètre démo" (UID 04A1B2C3D4E5F6), `
    + `poste "Poste 2" et ${DEMO_ITEMS.length} autres objets de démonstration`);
}

// Objets de démonstration de dev-seed : [UID ou null, nom, propriétés, notes].
const DEMO_ITEMS = [
  ['04B7C2D91A3E80', 'Oscilloscope Tektronix MDO34',
    { Marque: 'Tektronix', Modèle: 'MDO34', 'N° de série': 'C012345', Bande: '200 MHz' },
    'Sondes rangées dans la sacoche grise.\nNe pas débrancher pendant une acquisition longue.'],
  ['A1B2C3D4', 'Pied à coulisse numérique 150 mm',
    { Marque: 'Mitutoyo', Résolution: '0,01 mm' },
    'Pile CR2032 remplacée en octobre.'],
  ['04C8D1E2F3A4B5', 'Caméra thermique FLIR E8',
    { Marque: 'FLIR', Modèle: 'E8-XT' },
    ''],
  [null, 'Alimentation de laboratoire 30 V / 5 A',
    { Marque: 'Rohde & Schwarz', Modèle: 'HMC8041' },
    'Puce NFC à poser.'],
  [null, 'Clé dynamométrique 5–60 N·m', {}, ''],
];

// Création d'un compte (D-010 : seul moyen de créer un compte ; aucun compte par défaut).
// Le mot de passe et son empreinte ne sont jamais affichés ni journalisés.
async function userAdd() {
  const username = process.argv[3];
  if (process.argv.length !== 4) throw new Error('usage : node server/main.js user-add <identifiant>');
  // Format restreint : l'identifiant peut ainsi être affiché dans les pages sans échappement.
  if (!USERNAME_FORMAT.test(username)) {
    throw new Error('identifiant invalide : 1 à 64 caractères parmi A-Z a-z 0-9 . _ -');
  }
  const config = loadConfig();
  const db = openConfiguredDb(config);
  try {
    // Unicité insensible à la casse (COLLATE NOCASE sur la colonne). Vérifiée avant la
    // saisie du mot de passe pour ne pas la faire pour rien ; la contrainte UNIQUE reste le filet.
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
      throw new Error('identifiant déjà utilisé');
    }
    const password = await readNewPassword();
    const passwordHash = await hashPassword(password);
    try {
      db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
        .run(username, passwordHash, new Date().toISOString());
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new Error('identifiant déjà utilisé');
      throw err;
    }
  } finally {
    db.close();
  }
  console.log(`user-add : compte ${username} créé`);
}

// Mot de passe d'un nouveau compte. Terminal : saisie sans écho, demandée deux fois.
// Entrée non interactive (tests, scripts) : première ligne de l'entrée standard.
async function readNewPassword() {
  if (!process.stdin.isTTY) {
    // Avertissement utile notamment sous Git Bash (mintty), où l'entrée n'est pas vue comme un
    // terminal : la saisie y serait visible. Utiliser alors PowerShell ou « winpty node ... ».
    process.stderr.write('entrée standard non interactive : mot de passe lu sur la première ligne, sans confirmation\n');
    const password = await readFirstLine();
    const policyError = passwordPolicyError(password);
    if (policyError) throw new Error(policyError);
    return password;
  }
  const password = await readHidden('Mot de passe : ');
  const policyError = passwordPolicyError(password);
  if (policyError) throw new Error(policyError);
  if (await readHidden('Confirmation : ') !== password) throw new Error('les deux saisies diffèrent');
  return password;
}

// Saisie au terminal en mode brut : aucun caractère n'est renvoyé à l'écran.
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin } = process;
    let input = '';
    const finish = (err) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      if (err) reject(err);
      else resolve(input);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003' || ch === '\u0004') return finish(new Error('saisie interrompue')); // Ctrl-C, Ctrl-D
        if (ch === '\u007f' || ch === '\b') { input = [...input].slice(0, -1).join(''); continue; } // effacement
        if (ch < ' ') continue; // autres caractères de contrôle ignorés
        // Au-delà du plafond, on n'accumule plus (le contrôle de longueur refusera la saisie).
        if (Buffer.byteLength(input) <= MAX_PASSWORD_BYTES) input += ch;
      }
    };
    process.stderr.write(prompt);
    stdin.setEncoding('utf8');
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
  });
}

// Première ligne de l'entrée standard (sans le saut de ligne). La lecture s'arrête au premier
// saut de ligne ou après quelques Kio : une entrée démesurée n'est pas chargée en mémoire.
function readFirstLine() {
  return new Promise((resolve, reject) => {
    const { stdin } = process;
    const chunks = [];
    let size = 0;
    const done = () => {
      stdin.removeAllListeners('data');
      stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8').split('\n')[0].replace(/\r$/, ''));
    };
    stdin.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (chunk.includes(0x0a) || size > MAX_PASSWORD_BYTES + 2) done();
    });
    stdin.once('end', done);
    stdin.once('error', reject);
  });
}

const commands = { serve, app, 'dev-seed': devSeed, 'user-add': userAdd };
const command = Object.hasOwn(commands, process.argv[2]) ? commands[process.argv[2]] : null;
if (!command) {
  console.error('usage : node server/main.js <serve|app|dev-seed|user-add <identifiant>>');
  process.exit(2);
}
try {
  await command();
} catch (err) {
  console.error(`erreur : ${err.message}`);
  process.exit(1);
}
