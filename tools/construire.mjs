// Fabrique le paquet Windows de MetroTrack (étape U8, D-027) :
//   node tools/construire.mjs [--sortie <dossier>] [--zip] [--sea]
// Produit <sortie>/MetroTrack/ (par défaut <projet>/dist/MetroTrack/, ignoré par git) :
//   MetroTrack.exe            copie du node.exe qui exécute ce script (officiel, signé par la
//                             fondation OpenJS) : le renommage ne casse pas la signature
//                             Authenticode, Smart App Control le laisse donc passer
//   Installer MetroTrack.lnk  raccourci « double-clic » vers l'installateur (voir plus bas)
//   LISEZMOI.txt              une page pour l'utilisateur
//   metrotrack.ico            icône des raccourcis
//   app/                      le code : server/, web/, tools/{lanceur,lanceur-app,installer}.mjs
// Le contenu de app/ est une LISTE BLANCHE : ni tests, ni docs, ni dev/, ni données, ni
// configuration, ni clé ne peuvent s'y glisser.
//   --zip : archive <sortie>/MetroTrack.zip (PowerShell Compress-Archive), pour transmettre le paquet.
//   --sea : prépare en plus <sortie>/MetroTrack-sea.exe, exécutable unique (node --build-sea, useVfs).
//           NON SIGNÉ : il sera bloqué par Smart App Control tant qu'il n'est pas signé (étape U9).
//           Il n'est jamais exécuté ici.
//
// Le raccourci « Installer MetroTrack » : un .lnk contient normalement le chemin ABSOLU de sa
// cible, faux dès que le dossier est copié ailleurs. On s'appuie donc sur le champ « chemin
// relatif » du format .lnk (MS-SHLLINK, RELATIVE_PATH), que l'Explorateur utilise quand la cible
// absolue est introuvable. Le raccourci est écrit par WScript.Shell avec une cible absolue NEUTRE
// et inexistante (C:\MetroTrack\MetroTrack.exe, dossier de travail C:\MetroTrack), puis son chemin
// relatif est remplacé par « .\MetroTrack.exe ». Vérifié sur Windows 11 : l'Explorateur retrouve
// MetroTrack.exe à côté du raccourci et prend ce dossier comme dossier de travail, ce qui rend
// valable l'argument relatif app\tools\installer.mjs. Avantage : aucun chemin ni nom de la
// machine de construction n'est embarqué. Aucun .bat ni .ps1 (qu'une politique bloquerait).
// Limite constatée : Smart App Control refuse d'ouvrir un .lnk portant la « marque du web »
// (zip téléchargé ou reçu par courriel, puis extrait) ; MetroTrack.exe, signé, passe. LISEZMOI.txt
// demande donc de « Débloquer » le .zip avant de l'extraire, et propose en secours de glisser
// app\tools\installer.mjs sur MetroTrack.exe (fonctionne même avec la marque du web).

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';

const ROOT = resolve(import.meta.dirname, '..');
const NEUTRAL_DIR = 'C:\\MetroTrack';

/** Fichiers de app/ : [source relative au projet, destination relative à app/]. */
export function appFiles(root = ROOT) {
  const files = [['package.json', 'package.json']];
  for (const name of readdirSync(join(root, 'server'))) {
    if (name.endsWith('.js')) files.push([`server/${name}`, `server/${name}`]);
  }
  for (const name of readdirSync(join(root, 'server', 'migrations'))) {
    if (/^\d{3}_[a-z0-9_]+\.sql$/.test(name)) files.push([`server/migrations/${name}`, `server/migrations/${name}`]);
  }
  for (const entry of readdirSync(join(root, 'web', 'static'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/');
    files.push([rel, rel]);
  }
  for (const name of ['lanceur.mjs', 'lanceur-app.mjs', 'installer.mjs']) files.push([`tools/${name}`, `tools/${name}`]);
  return files;
}

/** État de la signature Authenticode d'un fichier : { status, signer } (PowerShell), ou null. */
export function authenticode(path) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $s = Get-AuthenticodeSignature -LiteralPath $env:MT_FICHIER; '
      + '[pscustomobject]@{ status = [string]$s.Status; signer = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress'],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, MT_FICHIER: path } });
    return JSON.parse(out);
  } catch {
    return null;
  }
}

/**
 * Remplace le champ RELATIVE_PATH d'un raccourci .lnk (MS-SHLLINK §2.4 StringData) et renvoie le
 * nouveau contenu. Structure : en-tête de 76 octets (LinkFlags à l'offset 20), puis, selon les
 * indicateurs, LinkTargetIDList (taille sur 2 octets + données), LinkInfo (taille sur 4 octets,
 * incluse), puis les chaînes (nombre de caractères sur 2 octets + UTF-16LE) dans l'ordre NAME,
 * RELATIVE_PATH, WORKING_DIR, ARGUMENTS, ICON_LOCATION, puis les blocs ExtraData.
 */
export function setRelativePath(lnk, relativePath) {
  const HAS_ID_LIST = 0x1, HAS_LINK_INFO = 0x2, IS_UNICODE = 0x80;
  const STRINGS = [[0x4, 'name'], [0x8, 'relativePath'], [0x10, 'workingDir'], [0x20, 'arguments'], [0x40, 'icon']];
  if (lnk.length < 76 || lnk.readUInt32LE(0) !== 0x4c) throw new Error('raccourci .lnk invalide');
  let flags = lnk.readUInt32LE(20);
  if (!(flags & IS_UNICODE)) throw new Error('raccourci .lnk non Unicode');
  let offset = 76;
  if (flags & HAS_ID_LIST) offset += 2 + lnk.readUInt16LE(offset);
  if (flags & HAS_LINK_INFO) offset += lnk.readUInt32LE(offset);
  const prefixEnd = offset;
  const strings = {};
  for (const [bit, key] of STRINGS) {
    if (!(flags & bit)) continue;
    const count = lnk.readUInt16LE(offset);
    strings[key] = lnk.subarray(offset + 2, offset + 2 + 2 * count).toString('utf16le');
    offset += 2 + 2 * count;
  }
  const extraData = lnk.subarray(offset);
  strings.relativePath = relativePath;
  flags |= 0x8;
  const header = Buffer.from(lnk.subarray(0, 76));
  header.writeUInt32LE(flags, 20);
  const parts = [header, lnk.subarray(76, prefixEnd)];
  for (const [, key] of STRINGS) {
    if (strings[key] === undefined) continue;
    const count = Buffer.alloc(2);
    count.writeUInt16LE(strings[key].length);
    parts.push(count, Buffer.from(strings[key], 'utf16le'));
  }
  parts.push(extraData);
  return Buffer.concat(parts);
}

/** Écrit le raccourci « Installer MetroTrack » portable (voir l'en-tête). */
function writeInstallerShortcut(path) {
  // Commande fixe ; chemin et textes par variables d'environnement (aucune injection possible).
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; $l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:MT_LNK); "
    + '$l.TargetPath = $env:MT_CIBLE; $l.Arguments = $env:MT_ARGUMENTS; $l.WorkingDirectory = $env:MT_DOSSIER; '
    + '$l.Description = $env:MT_DESCRIPTION; $l.WindowStyle = 7; $l.Save()'],
  {
    windowsHide: true,
    stdio: 'pipe',
    env: {
      ...process.env,
      MT_LNK: path,
      MT_CIBLE: `${NEUTRAL_DIR}\\MetroTrack.exe`,
      // --interactif : la console est réduite, messages et erreurs s'affichent en boîte de dialogue.
      MT_ARGUMENTS: 'app\\tools\\installer.mjs --interactif',
      MT_DOSSIER: NEUTRAL_DIR,
      MT_DESCRIPTION: 'Installer MetroTrack pour cet utilisateur',
    },
  });
  writeFileSync(path, setRelativePath(readFileSync(path), '.\\MetroTrack.exe'));
}

/** Construit le paquet dans <sortie>/MetroTrack. Renvoie { dir, signature }. */
export function build(outputRoot) {
  const dir = join(outputRoot, 'MetroTrack');
  // Ne supprime qu'un paquet précédent (reconnu à son MetroTrack.exe) ou un dossier vide.
  if (existsSync(dir)) {
    if (!existsSync(join(dir, 'MetroTrack.exe')) && readdirSync(dir).length > 0) {
      throw new Error(`${dir} existe et n'est pas un paquet MetroTrack : rien n'a été supprimé`);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  mkdirSync(join(dir, 'app'), { recursive: true });

  copyFileSync(process.execPath, join(dir, 'MetroTrack.exe'));
  for (const [src, dest] of appFiles()) {
    mkdirSync(resolve(dir, 'app', dest, '..'), { recursive: true });
    copyFileSync(join(ROOT, src), join(dir, 'app', dest));
  }
  copyFileSync(join(ROOT, 'tools', 'metrotrack.ico'), join(dir, 'metrotrack.ico'));
  // Fins de ligne Windows : lisible dans tous les éditeurs, y compris les plus anciens.
  writeFileSync(join(dir, 'LISEZMOI.txt'), readFileSync(join(ROOT, 'tools', 'LISEZMOI.txt'), 'utf8').replace(/\r?\n/g, '\r\n'));
  writeInstallerShortcut(join(dir, 'Installer MetroTrack.lnk'));

  return { dir, signature: authenticode(join(dir, 'MetroTrack.exe')) };
}

/** Archive .zip du paquet (PowerShell Compress-Archive). */
function zip(dir, outputRoot) {
  const archive = join(outputRoot, 'MetroTrack.zip');
  rmSync(archive, { force: true });
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Compress-Archive -LiteralPath $env:MT_SOURCE -DestinationPath $env:MT_ARCHIVE"],
  { windowsHide: true, stdio: 'pipe', env: { ...process.env, MT_SOURCE: dir, MT_ARCHIVE: archive } });
  return archive;
}

/** Exécutable unique non signé (jamais exécuté ici). */
function buildSea(outputRoot) {
  const output = join(outputRoot, 'MetroTrack-sea.exe');
  const work = mkdtempSync(join(tmpdir(), 'metrotrack-sea-'));
  try {
    // Les fichiers de l'application sont placés dans le système de fichiers virtuel de
    // l'exécutable, à côté du point d'entrée (tools/sea-entree.mjs), avec la même arborescence.
    const assets = Object.fromEntries(appFiles().map(([src, dest]) => [dest, join(ROOT, src)]));
    const config = {
      main: join(ROOT, 'tools', 'sea-entree.mjs'),
      mainFormat: 'module',
      output,
      useVfs: true,
      disableExperimentalSEAWarning: true,
      assets,
    };
    const configPath = join(work, 'sea-config.json');
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    execFileSync(process.execPath, ['--build-sea', configPath], { stdio: 'pipe', windowsHide: true });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return output;
}

async function main() {
  const { values } = parseArgs({
    options: {
      sortie: { type: 'string', default: join(ROOT, 'dist') },
      zip: { type: 'boolean', default: false },
      sea: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const outputRoot = resolve(values.sortie);
  const { dir, signature } = build(outputRoot);
  console.log(`paquet : ${dir}`);
  if (!signature) {
    console.log('signature de MetroTrack.exe : non vérifiée (PowerShell indisponible)');
  } else if (signature.status === 'Valid') {
    console.log(`signature de MetroTrack.exe : valide (${signature.signer})`);
  } else {
    console.log(`ATTENTION : signature de MetroTrack.exe « ${signature.status} » : Smart App Control le bloquera. Construisez avec le node.exe officiel.`);
    process.exitCode = 1;
  }
  if (values.zip) console.log(`archive : ${zip(dir, outputRoot)}`);
  if (values.sea) {
    console.log(`exécutable unique : ${buildSea(outputRoot)}`);
    console.log('ATTENTION : MetroTrack-sea.exe n\'est PAS signé ; il sera bloqué par Smart App Control tant qu\'il '
      + 'n\'est pas signé (étape U9). Il n\'a pas été exécuté ni testé.');
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (err) {
    console.error(`erreur : ${err.message}`);
    process.exitCode = 1;
  }
}
