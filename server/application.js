// Mode « application » installée (étape U8, D-027) : tout ce qu'il faut pour que MetroTrack démarre
// sur un PC sans aucune préparation manuelle.
//
// Dossier de données : %LOCALAPPDATA%\MetroTrack, ou celui de la variable METROTRACK_DATA.
//   config.json             créé au premier lancement (host 127.0.0.1, port choisi une fois pour toutes)
//   metrotrack.db           la base
//   tls/                    CA locale et certificat serveur, générés en JS pur (server/certificats.js)
//   sauvegardes/            copies quotidiennes de la base (VACUUM INTO), les 14 dernières
//   lanceur.log             journal du serveur (écrit par le lanceur, tools/lanceur.mjs)
//   code-installation.txt   code du premier lancement (server/installation.js), tant qu'aucun compte
//   fenetre/                profil dédié de la fenêtre Edge
//
// SÉCURITÉ :
//   - le serveur n'écoute que sur 127.0.0.1 : l'accès depuis d'autres PC (pare-feu, droits
//     d'administrateur) est hors du périmètre de U8 ;
//   - les clés privées sont écrites avec le mode 0o600 ; sous Windows ce mode est sans effet réel,
//     c'est l'ACL de %LOCALAPPDATA% (accessible au seul utilisateur et aux administrateurs) qui
//     protège le dossier ;
//   - fichiers créés de façon atomique (fichier ou dossier temporaire, puis renommage) : deux
//     lancements simultanés (double-clic, démarrage de session) ne produisent jamais une
//     configuration à moitié écrite ni un mélange de deux jeux de certificats ; le premier gagne.

import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, readdirSync, existsSync, linkSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { generateCa, generateServerCertificate } from './certificats.js';

export const CONFIG_FILE = 'config.json';
export const DB_FILE = 'metrotrack.db';
export const TLS_DIR = 'tls';
export const BACKUP_DIR = 'sauvegardes';
export const BACKUPS_KEPT = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
// Le certificat serveur est renouvelé (par la même CA) quand il expire dans moins de 30 jours.
const RENEW_BEFORE_MS = 30 * DAY_MS;
// Ports essayés au premier lancement, dans l'ordre ; à défaut, un port libre attribué par le système.
const PREFERRED_PORTS = [8443, 8444, 8445, 8446, 8447, 8448, 8449];

/** Dossier de données : METROTRACK_DATA, sinon %LOCALAPPDATA%\MetroTrack. */
export function dataDirectory(env = process.env) {
  if (env.METROTRACK_DATA) return resolve(env.METROTRACK_DATA);
  const base = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'MetroTrack');
}

/** Le port est-il libre sur 127.0.0.1 ? (0 : renvoie un port attribué par le système) */
function tryPort(port) {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once('error', () => resolvePromise(null));
    server.listen(port, '127.0.0.1', () => {
      const chosen = server.address().port;
      server.close(() => resolvePromise(chosen));
    });
  });
}

/** Premier port libre de la liste, sinon un port libre quelconque. */
export async function choosePort(preferred = PREFERRED_PORTS) {
  for (const port of preferred) {
    const free = await tryPort(port);
    if (free !== null) return free;
  }
  return tryPort(0);
}

/**
 * Écrit `content` dans `path` seulement si le fichier n'existe pas encore, sans jamais laisser un
 * fichier partiel : écriture dans un fichier temporaire, puis lien physique (qui échoue si la
 * cible existe déjà : le premier arrivé gagne). Renvoie true si c'est nous qui l'avons créé.
 */
function writeIfAbsent(path, content, mode = 0o644) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Remplace `path` de façon atomique (fichier temporaire puis renommage). */
function replaceFile(path, content, mode = 0o644) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { mode });
  renameSync(tmp, path);
}

/**
 * Certificats du dossier `tlsDir` (ca.crt, ca.key, server.crt, server.key) :
 *   - absents : CA + certificat serveur générés dans un dossier temporaire, puis ce dossier est
 *     renommé en `tlsDir` (atomique ; si un autre processus a gagné, on garde les siens) ;
 *   - certificat serveur expiré ou proche de l'expiration : un nouveau, signé par la même CA
 *     (la CA, que d'éventuels clients ont pu épingler, ne change pas).
 * Renvoie 'crees', 'renouveles' ou 'inchanges'.
 */
export function ensureCertificates(tlsDir, { now = new Date() } = {}) {
  const file = (name) => join(tlsDir, name);
  if (!existsSync(file('server.crt'))) {
    const parent = resolve(tlsDir, '..');
    mkdirSync(parent, { recursive: true });
    const tmpDir = mkdtempSync(join(parent, '.tls-'));
    try {
      const ca = generateCa({ now });
      const server = generateServerCertificate(ca, { now });
      writeFileSync(join(tmpDir, 'ca.crt'), ca.cert);
      writeFileSync(join(tmpDir, 'ca.key'), ca.key, { mode: 0o600 });
      writeFileSync(join(tmpDir, 'server.key'), server.key, { mode: 0o600 });
      writeFileSync(join(tmpDir, 'server.crt'), server.cert);
      try {
        renameSync(tmpDir, tlsDir);
        return 'crees';
      } catch (err) {
        // Dossier déjà présent : un autre lancement l'a créé entre-temps (ou un dossier tls/
        // incomplet existe : on ne l'écrase pas, l'erreur de lecture le signalera).
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(err.code) || !existsSync(tlsDir)) throw err;
        if (!existsSync(file('server.crt'))) {
          throw new Error(`dossier ${tlsDir} incomplet (server.crt absent) : supprimez-le pour régénérer les certificats`);
        }
        return 'inchanges';
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  const current = new X509Certificate(readFileSync(file('server.crt')));
  if (Date.parse(current.validTo) - now.getTime() > RENEW_BEFORE_MS) return 'inchanges';
  const ca = { cert: readFileSync(file('ca.crt'), 'utf8'), key: readFileSync(file('ca.key'), 'utf8') };
  const server = generateServerCertificate(ca, { now });
  // Clé d'abord, certificat ensuite : un lecteur concurrent verrait au pire l'ancien certificat
  // avec la nouvelle clé pendant un instant, ce que le serveur refuserait au démarrage (il ne
  // démarrerait pas, sans risque) ; aucun processus n'est censé lire pendant ce renouvellement.
  replaceFile(file('server.key'), server.key, 0o600);
  replaceFile(file('server.crt'), server.cert);
  return 'renouveles';
}

/**
 * Prépare le dossier de données (configuration et certificats) et renvoie le chemin de config.json.
 * Une configuration existante n'est jamais réécrite (elle a pu être adaptée à la main).
 * @param {string} dir dossier de données
 * @param {{ preferredPorts?: number[], now?: Date }} options
 */
export async function prepareDataDir(dir, { preferredPorts = PREFERRED_PORTS, now = new Date() } = {}) {
  mkdirSync(dir, { recursive: true });
  const configPath = join(dir, CONFIG_FILE);
  if (!existsSync(configPath)) {
    const config = {
      host: '127.0.0.1',
      port: await choosePort(preferredPorts),
      dbPath: DB_FILE,
      tls: { certPath: `${TLS_DIR}/server.crt`, keyPath: `${TLS_DIR}/server.key` },
    };
    writeIfAbsent(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  ensureCertificates(join(dir, TLS_DIR), { now });
  return configPath;
}

/** Ports préférés lus dans METROTRACK_PORT (tests, essais) : un entier, sinon la liste par défaut. */
export function preferredPortsFromEnv(env = process.env) {
  const value = env.METROTRACK_PORT;
  if (value === undefined || value === '') return PREFERRED_PORTS;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error('METROTRACK_PORT invalide (entier de 1 à 65535 attendu)');
  }
  return [Number(value)];
}

// ---------------------------------------------------------------------------------------------
// Sauvegardes quotidiennes
// ---------------------------------------------------------------------------------------------

// Nom : metrotrack-AAAA-MM-JJTHH-MM-SSZ.db (heure UTC ; l'ordre alphabétique est l'ordre
// chronologique). Seuls les fichiers de cette forme exacte sont comptés et supprimés.
const BACKUP_NAME = /^metrotrack-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.db$/;

export function backupName(date) {
  return `metrotrack-${date.toISOString().slice(0, 19).replaceAll(':', '-')}Z.db`;
}

/** Sauvegardes présentes, de la plus ancienne à la plus récente : [{ name, date }]. */
export function listBackups(backupDir) {
  let names;
  try {
    names = readdirSync(backupDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names
    .map((name) => {
      const m = BACKUP_NAME.exec(name);
      return m ? { name, date: new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`) } : null;
    })
    .filter((b) => b && !Number.isNaN(b.date.getTime()))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Sauvegarde la base si la dernière sauvegarde date de plus de 24 h (ou s'il n'y en a aucune),
 * puis ne garde que les `kept` plus récentes. Renvoie le chemin créé, ou null.
 * VACUUM INTO écrit une copie cohérente et compacte de la base ouverte (une transaction de
 * lecture : les écritures continuent pendant ce temps grâce au mode WAL). Le chemin est passé en
 * paramètre lié, jamais inséré dans le texte SQL. La copie est d'abord écrite sous un nom
 * temporaire : une sauvegarde interrompue n'est jamais prise pour une sauvegarde valide.
 */
export function backupIfDue(db, backupDir, { now = new Date(), kept = BACKUPS_KEPT } = {}) {
  const last = listBackups(backupDir).at(-1);
  let created = null;
  if (!last || now.getTime() - last.date.getTime() >= DAY_MS) {
    mkdirSync(backupDir, { recursive: true });
    const name = backupName(now);
    const final = join(backupDir, name);
    const tmp = join(backupDir, `${name}.${process.pid}.tmp`);
    rmSync(tmp, { force: true }); // VACUUM INTO refuse un fichier existant
    try {
      db.prepare('VACUUM INTO ?').run(tmp);
      renameSync(tmp, final);
    } finally {
      rmSync(tmp, { force: true });
    }
    created = final;
  }
  const all = listBackups(backupDir);
  for (const old of all.slice(0, Math.max(0, all.length - kept))) {
    rmSync(join(backupDir, old.name), { force: true });
  }
  return created;
}

/**
 * Sauvegarde au démarrage si besoin, puis vérification toutes les heures (une vérification
 * horaire rattrape aussi une mise en veille du PC, contrairement à un minuteur de 24 h).
 * Une sauvegarde qui échoue est journalisée sans arrêter le serveur. Renvoie le minuteur.
 */
export function startBackups(db, backupDir, { log = console } = {}) {
  const run = () => {
    try {
      const created = backupIfDue(db, backupDir);
      if (created) log.log(`sauvegarde de la base : ${created}`);
    } catch (err) {
      log.error(`erreur : sauvegarde de la base impossible : ${err.message}`);
    }
  };
  run();
  const timer = setInterval(run, 60 * 60 * 1000);
  timer.unref();
  return timer;
}
