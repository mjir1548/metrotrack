// Lanceur de l'application installée (étape U8, D-027). C'est la cible des raccourcis « MetroTrack » :
//   MetroTrack.exe app\tools\lanceur-app.mjs [--boite-erreur]        démarre le serveur au besoin, ouvre la fenêtre
//   MetroTrack.exe app\tools\lanceur-app.mjs --serveur-seul          démarre seulement le serveur (ouverture de session)
//   MetroTrack.exe app\tools\lanceur-app.mjs --arreter               arrête le serveur
// MetroTrack.exe est une copie renommée du node.exe officiel, signé par la fondation OpenJS
// (Smart App Control bloque tout .exe non signé).
//
// Dossier de données : %LOCALAPPDATA%\MetroTrack, ou METROTRACK_DATA (server/application.js).
// Au premier lancement, il est préparé ici, AVANT de démarrer le serveur : configuration (port
// choisi une fois pour toutes), certificats générés en JS pur, base créée et migrée. Le lanceur
// connaît ainsi le port et l'empreinte du certificat avant que le serveur réponde, et deux
// serveurs lancés en même temps ne se disputent pas la création de la base.
//
// Sécurité : mêmes règles que tools/lanceur.mjs (D-018), dont ce fichier réutilise les fonctions :
// la fenêtre Edge (profil dédié <données>\fenetre) ne fait confiance qu'à la clé publique du
// certificat de CE serveur ; le code d'installation est transmis à la fenêtre sans être affiché ;
// --arreter ne tue que le serveur MetroTrack vérifié de cette installation.

import { join, resolve, dirname } from 'node:path';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadLauncherConfig, ensureServer, stopServer, openWindow, showMessage } from './lanceur.mjs';
import { dataDirectory, prepareDataDir, preferredPortsFromEnv, CONFIG_FILE } from '../server/application.js';
import { openDb } from '../server/db.js';

const USAGE = 'usage : MetroTrack.exe app\\tools\\lanceur-app.mjs [--serveur-seul | --arreter] [--boite-erreur]';

/** Prépare le dossier de données (config, certificats, base) ; renvoie la config du lanceur. */
export async function prepare(dir) {
  const configPath = await prepareDataDir(dir, { preferredPorts: preferredPortsFromEnv() });
  // Base créée et migrée ici (une seule fois, par un seul processus) : voir l'en-tête.
  const { dbPath } = JSON.parse(readFileSync(configPath, 'utf8'));
  const fullDbPath = resolve(dirname(configPath), dbPath);
  mkdirSync(dirname(fullDbPath), { recursive: true });
  openDb(fullDbPath).close();
  return loadLauncherConfig(configPath);
}

export async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        'serveur-seul': { type: 'boolean', default: false },
        arreter: { type: 'boolean', default: false },
        'boite-erreur': { type: 'boolean', default: false },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`erreur : ${err.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  const notify = (message) => {
    console.log(message);
    if (values['boite-erreur']) showMessage(message);
  };
  const dir = dataDirectory();
  try {
    if (values.arreter) {
      const configPath = join(dir, CONFIG_FILE);
      if (!existsSync(configPath)) {
        console.log('MetroTrack n\'a jamais été démarré (aucune configuration) : rien à arrêter');
        return;
      }
      const { stopped, message } = stopServer(loadLauncherConfig(configPath));
      console.log(message);
      process.exitCode = stopped ? 0 : 1;
      return;
    }
    const config = await prepare(dir);
    const { started, pid } = await ensureServer(config, { command: 'app' });
    console.log(started ? `serveur démarré (PID ${pid}), journal : ${config.logPath}` : 'serveur déjà en cours d\'exécution');
    if (values['serveur-seul']) return;
    openWindow(config, join(dir, 'fenetre'), notify);
  } catch (err) {
    console.error(`erreur : ${err.message}`);
    if (values['boite-erreur']) showMessage(`MetroTrack n'a pas pu démarrer :\n${err.message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
