// Installateur de MetroTrack pour l'utilisateur courant, SANS droits d'administrateur (étape U8, D-027).
// Lancé depuis le paquet construit par tools/construire.mjs (dossier MetroTrack/ décompressé) :
//   « Installer MetroTrack » (raccourci du paquet) = MetroTrack.exe app\tools\installer.mjs --interactif
//   MetroTrack.exe app\tools\installer.mjs [--sans-lancer] [--interactif]
//   MetroTrack.exe app\tools\installer.mjs --desinstaller [--tout [--oui]] [--interactif]
//
// Installation :
//   1. arrête le serveur d'une installation précédente (mise à jour par-dessus) ;
//   2. copie le paquet dans %LOCALAPPDATA%\Programs\MetroTrack (le dossier précédent est remplacé) ;
//   3. crée les raccourcis « MetroTrack » (Bureau, menu Démarrer), « Désinstaller MetroTrack »
//      (menu Démarrer) et « MetroTrack (serveur) » dans le dossier Démarrage de l'utilisateur, qui
//      démarre le serveur à l'ouverture de session (les boîtiers doivent pouvoir envoyer leurs
//      scans même fenêtre fermée) ;
//   4. lance l'application (sauf --sans-lancer).
// Désinstallation : arrête le serveur, retire les raccourcis et le programme ; les données
// (%LOCALAPPDATA%\MetroTrack : base, sauvegardes, certificats) sont GARDÉES, sauf --tout, qui
// demande une confirmation (boîte de dialogue avec --interactif, ou --oui en ligne de commande).
//
// Emplacements (surchargeables, pour les tests et les essais) :
//   programme : %LOCALAPPDATA%\Programs\MetroTrack     (variable LOCALAPPDATA)
//   données   : %LOCALAPPDATA%\MetroTrack              (METROTRACK_DATA, voir server/application.js)
//   menu      : %APPDATA%\Microsoft\Windows\Start Menu\Programs, Démarrage : …\Programs\Startup (APPDATA)
//   Bureau    : dossier Bureau de Windows (gère un Bureau redirigé vers OneDrive), ou METROTRACK_BUREAU
//
// SÉCURITÉ :
//   - aucun droit d'administrateur, rien hors du profil de l'utilisateur, aucune tâche planifiée,
//     aucune clé de registre ;
//   - les raccourcis sont écrits par PowerShell (objet COM WScript.Shell) avec une commande fixe :
//     chemins et textes passent par une variable d'environnement (JSON), jamais dans le texte de
//     la commande (aucune injection possible, comme tools/installer-raccourci.mjs) ;
//   - suppression prudente : le dossier du programme n'est supprimé que s'il contient
//     MetroTrack.exe et cet installateur ; celui des données, que s'il contient config.json ; un
//     raccourci, que s'il pointe vers le MetroTrack.exe installé.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, openSync, closeSync } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, basename } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { dataDirectory, CONFIG_FILE } from '../server/application.js';
import { showMessage } from './lanceur.mjs';

// Racine du paquet : …\MetroTrack\app\tools\installer.mjs → …\MetroTrack
export const PACKAGE_ROOT = resolve(import.meta.dirname, '..', '..');
export const EXE_NAME = 'MetroTrack.exe';
const LAUNCHER = join('app', 'tools', 'lanceur-app.mjs');
const INSTALLER = join('app', 'tools', 'installer.mjs');
const ICON = 'metrotrack.ico';
// Fichier du paquet qui n'a pas de sens une fois installé.
const PACKAGE_ONLY = new Set(['Installer MetroTrack.lnk']);

/** Emplacements de l'installation (fonction pure, hormis la requête du Bureau). */
export function installPaths(env = process.env) {
  const localAppData = env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  const appData = env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  const programDir = join(localAppData, 'Programs', 'MetroTrack');
  const menuDir = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const desktopDir = env.METROTRACK_BUREAU ? resolve(env.METROTRACK_BUREAU) : windowsDesktop();
  return {
    programDir,
    dataDir: dataDirectory(env),
    exe: join(programDir, EXE_NAME),
    shortcuts: {
      desktop: join(desktopDir, 'MetroTrack.lnk'),
      menu: join(menuDir, 'MetroTrack.lnk'),
      uninstall: join(menuDir, 'Désinstaller MetroTrack.lnk'),
      startup: join(menuDir, 'Startup', 'MetroTrack (serveur).lnk'),
    },
  };
}

function powershell(command, env = {}) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...env },
  });
}

function windowsDesktop() {
  const out = powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')").trim();
  if (!out) throw new Error('dossier Bureau introuvable');
  return out;
}

/** Description des raccourcis à créer (fonction pure). */
export function shortcutSpecs(paths) {
  const { programDir, exe, shortcuts } = paths;
  // Guillemets : le chemin peut contenir des espaces (un chemin Windows ne contient jamais de
  // guillemet). --boite-erreur : la console du raccourci est réduite, les erreurs s'affichent
  // donc aussi dans une boîte de dialogue.
  const launcher = `"${join(programDir, LAUNCHER)}"`;
  const common = { target: exe, workingDirectory: programDir, icon: `${join(programDir, ICON)},0`, windowStyle: 7 };
  return [
    { ...common, path: shortcuts.desktop, arguments: `${launcher} --boite-erreur`, description: 'MetroTrack — inventaire' },
    { ...common, path: shortcuts.menu, arguments: `${launcher} --boite-erreur`, description: 'MetroTrack — inventaire' },
    { ...common, path: shortcuts.uninstall, arguments: `"${join(programDir, INSTALLER)}" --desinstaller --interactif`, description: 'Désinstaller MetroTrack (les données sont gardées)' },
    { ...common, path: shortcuts.startup, arguments: `${launcher} --serveur-seul --boite-erreur`, description: 'Démarre le serveur MetroTrack à l\'ouverture de session' },
  ];
}

// Commande fixe : les données arrivent en JSON par la variable MT_RACCOURCIS.
const CREATE_SHORTCUTS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
foreach ($r in (ConvertFrom-Json $env:MT_RACCOURCIS)) {
  New-Item -ItemType Directory -Force -Path (Split-Path -LiteralPath $r.path) | Out-Null
  $lnk = $shell.CreateShortcut($r.path)
  $lnk.TargetPath = $r.target
  $lnk.Arguments = $r.arguments
  $lnk.WorkingDirectory = $r.workingDirectory
  $lnk.WindowStyle = $r.windowStyle
  $lnk.Description = $r.description
  $lnk.IconLocation = $r.icon
  $lnk.Save()
}`;

// Ne supprime un raccourci que s'il pointe vers le MetroTrack.exe installé (MT_CIBLE) : un
// raccourci du même nom créé par autre chose (ex. le lanceur de démonstration, D-018) est gardé.
const REMOVE_SHORTCUTS = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$shell = New-Object -ComObject WScript.Shell
foreach ($chemin in (ConvertFrom-Json $env:MT_RACCOURCIS)) {
  if (Test-Path -LiteralPath $chemin) {
    if ($shell.CreateShortcut($chemin).TargetPath -eq $env:MT_CIBLE) {
      Remove-Item -LiteralPath $chemin
      Write-Output "supprime:$chemin"
    } else {
      Write-Output "garde:$chemin"
    }
  }
}`;

export function createShortcuts(specs) {
  powershell(CREATE_SHORTCUTS, { MT_RACCOURCIS: JSON.stringify(specs) });
}

/** Supprime les raccourcis qui pointent vers `exe`. Renvoie { removed: [], kept: [] }. */
export function removeShortcuts(paths) {
  const out = powershell(REMOVE_SHORTCUTS, { MT_RACCOURCIS: JSON.stringify(Object.values(paths.shortcuts)), MT_CIBLE: paths.exe });
  const lines = out.split(/\r?\n/);
  return {
    removed: lines.filter((l) => l.startsWith('supprime:')).map((l) => l.slice(9)),
    kept: lines.filter((l) => l.startsWith('garde:')).map((l) => l.slice(6)),
  };
}

/** `child` est-il `parent` ou un de ses sous-dossiers ? (insensible à la casse, comme Windows) */
export function isInside(child, parent) {
  const rel = relative(parent.toLowerCase(), child.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Dossier du programme reconnaissable comme une installation de MetroTrack. */
function looksLikeProgram(dir) {
  return existsSync(join(dir, EXE_NAME)) && existsSync(join(dir, INSTALLER));
}

/**
 * Arrête le serveur de l'installation existante, avec SON lanceur (qui vérifie le processus).
 * Renvoie le message du lanceur ('' s'il n'y a pas d'installation), utile si la suppression échoue.
 */
function stopInstalledServer(paths) {
  const launcher = join(paths.programDir, LAUNCHER);
  if (!existsSync(paths.exe) || !existsSync(launcher)) return '';
  const result = spawnSync(paths.exe, [launcher, '--arreter'], { encoding: 'utf8', windowsHide: true });
  const message = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  // Code 0 : un serveur vérifié a été arrêté. L'arrêt (TerminateProcess) est asynchrone : on
  // attend que le processus ait disparu, sinon son exécutable reste verrouillé quelques instants.
  const pid = Number(/\(PID (\d+)\)/.exec(message)?.[1]);
  if (result.status === 0 && Number.isSafeInteger(pid)) {
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 100 && isAlive(pid); i++) Atomics.wait(pause, 0, 0, 100);
  }
  return message;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0); // signal 0 : test d'existence, rien n'est envoyé
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Supprime le dossier du programme ; en cas d'échec, l'erreur donne le résultat de l'arrêt du serveur.
 * Avant toute suppression, on vérifie que MetroTrack.exe peut être ouvert en écriture (ce qui est
 * impossible tant qu'un processus l'exécute) : sinon, on s'arrêterait au milieu, avec un programme
 * à moitié supprimé.
 */
function removeProgramDir(paths, stopMessage) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; existsSync(paths.exe); attempt++) {
    try {
      closeSync(openSync(paths.exe, 'r+'));
      break;
    } catch (err) {
      if (attempt >= 50) {
        throw new Error(`${paths.exe} est en cours d'utilisation : rien n'a été supprimé ; fermez MetroTrack et recommencez`
          + (stopMessage ? ` [arrêt du serveur : ${stopMessage}]` : ''), { cause: err });
      }
      Atomics.wait(pause, 0, 0, 100);
    }
  }
  try {
    rmSync(paths.programDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch (err) {
    throw new Error(`suppression de ${paths.programDir} impossible (${err.code ?? err.message}) ; fermez MetroTrack et recommencez`
      + (stopMessage ? ` [arrêt du serveur : ${stopMessage}]` : ''), { cause: err });
  }
}

/** Installation. Renvoie un résumé (texte). */
export function install(paths, { launch = true } = {}) {
  if (!looksLikeProgram(PACKAGE_ROOT)) {
    throw new Error(`à lancer depuis le paquet MetroTrack (dossier contenant ${EXE_NAME} et app\\) : ${PACKAGE_ROOT}`);
  }
  const fromInstalled = isInside(PACKAGE_ROOT, paths.programDir);
  if (!fromInstalled) {
    if (existsSync(paths.programDir) && !looksLikeProgram(paths.programDir)) {
      throw new Error(`${paths.programDir} existe mais ne ressemble pas à une installation de MetroTrack : rien n'a été modifié`);
    }
    const stopMessage = stopInstalledServer(paths);
    removeProgramDir(paths, stopMessage);
    mkdirSync(dirname(paths.programDir), { recursive: true });
    cpSync(PACKAGE_ROOT, paths.programDir, {
      recursive: true,
      filter: (src) => !(dirname(src) === PACKAGE_ROOT && PACKAGE_ONLY.has(basename(src))),
    });
  }
  createShortcuts(shortcutSpecs(paths));
  if (launch) {
    const child = spawn(paths.exe, [join(paths.programDir, LAUNCHER), '--boite-erreur'], {
      cwd: paths.programDir, detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.unref();
  }
  return [
    `MetroTrack est installé dans ${paths.programDir}`,
    `données : ${paths.dataDir}`,
    `raccourcis : ${Object.values(paths.shortcuts).join(' ; ')}`,
  ].join('\n');
}

/**
 * Suppression du dossier du programme. Si l'installateur tourne lui-même depuis ce dossier
 * (raccourci « Désinstaller MetroTrack »), Windows interdit de supprimer l'exécutable en cours :
 * un cmd.exe détaché, sans fenêtre, réessaie de supprimer le dossier toutes les deux secondes
 * pendant une douzaine de secondes, le temps que ce processus se termine.
 * (PowerShell ne s'exécute pas du tout sans console, ce que produit un lancement détaché.)
 * SÉCURITÉ : le chemin passe par la variable d'environnement MT_DOSSIER, développée par cmd
 * TOUJOURS entre guillemets (un chemin Windows ne peut pas contenir de guillemet : & | ( ) ^ %
 * éventuels y restent littéraux) ; /v:off : pas de développement retardé (« ! »).
 * Renvoie 'supprime' ou 'differe'.
 */
function removeProgram(paths, stopMessage) {
  if (!existsSync(paths.programDir)) return 'supprime';
  if (!looksLikeProgram(paths.programDir)) {
    throw new Error(`${paths.programDir} ne ressemble pas à une installation de MetroTrack : non supprimé`);
  }
  if (isInside(process.execPath, paths.programDir) || isInside(process.cwd(), paths.programDir)) {
    const attempt = 'ping -n 3 127.0.0.1 >nul & rmdir /s /q "%MT_DOSSIER%" 2>nul';
    const child = spawn(process.env.ComSpec || 'cmd.exe', [`/d /v:off /s /c "${Array(6).fill(attempt).join(' & ')}"`], {
      cwd: tmpdir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      // Ligne de commande transmise telle quelle : cmd.exe ne comprend pas l'échappement \" de Node.
      windowsVerbatimArguments: true,
      env: { ...process.env, MT_DOSSIER: paths.programDir },
    });
    child.unref();
    return 'differe';
  }
  removeProgramDir(paths, stopMessage);
  return 'supprime';
}

/** Boîte de dialogue Oui/Non (PowerShell, texte par variable d'environnement). */
function confirmBox(message) {
  const out = powershell(
    'Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show($env:MT_MESSAGE, "MetroTrack", "YesNo", "Warning")',
    { MT_MESSAGE: message },
  ).trim();
  return out === 'Yes';
}

/** Désinstallation. everything : supprimer aussi les données (déjà confirmé). Renvoie un résumé. */
export function uninstall(paths, { everything = false } = {}) {
  const stopMessage = stopInstalledServer(paths);
  const { removed, kept } = removeShortcuts(paths);
  const program = removeProgram(paths, stopMessage);
  const lines = ['MetroTrack est désinstallé.'];
  if (removed.length) lines.push(`raccourcis retirés : ${removed.length}`);
  if (kept.length) lines.push(`raccourcis gardés (ils ne pointent pas vers ce programme) : ${kept.join(' ; ')}`);
  if (everything) {
    if (existsSync(paths.dataDir)) {
      if (!existsSync(join(paths.dataDir, CONFIG_FILE))) {
        throw new Error(`${paths.dataDir} ne ressemble pas à un dossier de données MetroTrack : non supprimé`);
      }
      try {
        rmSync(paths.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (err) {
        throw new Error(`données non supprimées (fermez la fenêtre MetroTrack puis recommencez) : ${err.message}`);
      }
    }
    lines.push(`données supprimées : ${paths.dataDir}`);
  } else {
    lines.push(`Vos données sont conservées dans ${paths.dataDir}`);
  }
  if (program === 'differe') lines.push('Le dossier du programme sera supprimé dans quelques secondes.');
  return lines.join('\n');
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        desinstaller: { type: 'boolean', default: false },
        tout: { type: 'boolean', default: false },
        oui: { type: 'boolean', default: false },
        'sans-lancer': { type: 'boolean', default: false },
        interactif: { type: 'boolean', default: false },
      },
      strict: true,
    }));
    if (values.tout && !values.desinstaller) throw new Error('--tout ne va qu\'avec --desinstaller');
  } catch (err) {
    console.error(`erreur : ${err.message}\nusage : MetroTrack.exe app\\tools\\installer.mjs [--sans-lancer] | --desinstaller [--tout [--oui]]  [--interactif]`);
    process.exitCode = 2;
    return;
  }
  const tell = (message) => {
    console.log(message);
    if (values.interactif) showMessage(message);
  };
  try {
    const paths = installPaths();
    if (!values.desinstaller) {
      console.log(install(paths, { launch: !values['sans-lancer'] }));
      return;
    }
    let everything = false;
    if (values.tout) {
      const question = `Supprimer AUSSI toutes les données de MetroTrack (inventaire, historique, sauvegardes) ?\n${paths.dataDir}\n\nCette action est définitive.`;
      everything = values.oui || (values.interactif && confirmBox(question));
      if (!everything) {
        tell(values.interactif ? 'Désinstallation annulée : rien n\'a été supprimé.' : 'erreur : --tout supprime définitivement les données ; ajoutez --oui pour confirmer');
        process.exitCode = 1;
        return;
      }
    }
    tell(uninstall(paths, { everything }));
  } catch (err) {
    console.error(`erreur : ${err.message}`);
    if (values.interactif) showMessage(`MetroTrack : ${err.message}`);
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
