// Paquet Windows (étape U8) : tools/construire.mjs et tools/installer.mjs.
// Tout se passe dans un dossier temporaire : paquet construit là, installation avec LOCALAPPDATA,
// APPDATA et METROTRACK_BUREAU détournés vers ce dossier. On vérifie aussi que le vrai Bureau et
// le vrai dossier Démarrage ne sont pas touchés. Ports libres uniquement.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname, userInfo } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { build, appFiles, authenticode, setRelativePath } from '../tools/construire.mjs';
import { isInside, shortcutSpecs } from '../tools/installer.mjs';

const ROOT = join(import.meta.dirname, '..');
const isWindows = process.platform === 'win32';
const winOnly = !isWindows && 'Windows uniquement';
let base, pkg;

const freePort = () => new Promise((resolve) => {
  const s = createTcpServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** Tous les fichiers d'un dossier, chemins relatifs avec « / ». */
const listFiles = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => relative(dir, join(e.parentPath, e.name)).replaceAll('\\', '/'))
  .sort();

/** Lecture indépendante des chaînes d'un .lnk (MS-SHLLINK), pour les vérifications. */
function lnkStrings(buf) {
  const flags = buf.readUInt32LE(20);
  let off = 76;
  if (flags & 0x1) off += 2 + buf.readUInt16LE(off);
  if (flags & 0x2) off += buf.readUInt32LE(off);
  const out = {};
  for (const [bit, key] of [[0x4, 'name'], [0x8, 'relativePath'], [0x10, 'workingDir'], [0x20, 'arguments'], [0x40, 'icon']]) {
    if (!(flags & bit)) continue;
    const n = buf.readUInt16LE(off);
    out[key] = buf.subarray(off + 2, off + 2 + 2 * n).toString('utf16le');
    off += 2 + 2 * n;
  }
  return out;
}

/** Cible, arguments et dossier de travail des raccourcis d'un dossier (PowerShell, WScript.Shell). */
function readShortcuts(dir) {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8; $s = New-Object -ComObject WScript.Shell; '
    + '@(Get-ChildItem -LiteralPath $env:MT_DOSSIER -Recurse -Filter *.lnk | ForEach-Object { $l = $s.CreateShortcut($_.FullName); '
    + '[pscustomobject]@{ path = $_.FullName; target = $l.TargetPath; arguments = $l.Arguments; workingDirectory = $l.WorkingDirectory; icon = $l.IconLocation } }) | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, MT_DOSSIER: dir } }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** Dossiers réels de l'utilisateur, pour vérifier qu'ils ne changent pas. */
function realFolders() {
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop'); [Environment]::GetFolderPath('Programs'); [Environment]::GetFolderPath('Startup')"],
  { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
  return out;
}
const snapshot = (dirs) => dirs.map((d) => {
  try {
    return readdirSync(d).filter((n) => /metrotrack/i.test(n)).map((n) => `${n}:${statSync(join(d, n)).mtimeMs}`).join('|');
  } catch {
    return '';
  }
});

before(() => {
  base = mkdtempSync(join(tmpdir(), 'metrotrack-paquet-'));
});
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));

test('construire : contenu exact du paquet (liste blanche), exclusions, signature conservée', { skip: winOnly, timeout: 60_000 }, () => {
  const result = build(join(base, 'dist'));
  pkg = result.dir;
  const files = listFiles(pkg);
  const expected = [
    'Installer MetroTrack.lnk', 'LISEZMOI.txt', 'MetroTrack.exe', 'metrotrack.ico',
    ...appFiles().map(([, dest]) => `app/${dest}`),
  ].sort();
  assert.deepEqual(files, expected);
  // Rien qui ne doive être livré.
  for (const f of files) {
    assert.doesNotMatch(f, /^app\/(test|docs|dev|data|dist)\//, f);
    assert.doesNotMatch(f, /(^|\/)config\.json$|\.key$|\.db(-wal|-shm)?$|\.test\.js$|\.sh$|simulateur|installer-raccourci|construire|sea-entree/, f);
  }
  for (const f of ['server/main.js', 'server/certificats.js', 'server/application.js', 'server/migrations/001_init.sql',
    'web/static/style.css', 'web/static/fonts/Inter-Variable.ttf', 'web/static/fonts/OFL-Inter.txt',
    'tools/lanceur.mjs', 'tools/lanceur-app.mjs', 'tools/installer.mjs', 'package.json']) {
    assert.ok(files.includes(`app/${f}`), f);
  }
  assert.equal(JSON.parse(readFileSync(join(pkg, 'app', 'package.json'), 'utf8')).type, 'module');
  assert.equal(statSync(join(pkg, 'MetroTrack.exe')).size, statSync(process.execPath).size);
  assert.match(readFileSync(join(pkg, 'LISEZMOI.txt'), 'utf8'), /\r\nINSTALLER\r\n/);

  // Signature Authenticode : la copie renommée garde celle du node.exe d'origine.
  const source = authenticode(process.execPath);
  if (source === null) return; // PowerShell indisponible
  assert.deepEqual(result.signature, source);
  if (source.status === 'Valid') assert.match(result.signature.signer, /OpenJS Foundation/);
});

test('construire : refuse d\'effacer un dossier de sortie qui n\'est pas un paquet', { skip: winOnly }, () => {
  const out = join(base, 'autre');
  mkdirSync(join(out, 'MetroTrack'), { recursive: true });
  writeFileSync(join(out, 'MetroTrack', 'précieux.txt'), 'x');
  assert.throws(() => build(out), /n'est pas un paquet MetroTrack/);
  assert.ok(existsSync(join(out, 'MetroTrack', 'précieux.txt')));
});

test('raccourci « Installer MetroTrack » : chemin relatif, arguments relatifs, aucun chemin ni nom de la machine de construction', { skip: winOnly }, () => {
  const lnk = readFileSync(join(pkg, 'Installer MetroTrack.lnk'));
  const s = lnkStrings(lnk);
  assert.equal(s.relativePath, '.\\MetroTrack.exe');
  assert.equal(s.arguments, 'app\\tools\\installer.mjs --interactif');
  assert.equal(s.workingDir, 'C:\\MetroTrack');
  const text = lnk.toString('latin1') + lnk.toString('utf16le') + lnk.subarray(1).toString('utf16le');
  for (const secret of [ROOT, base, hostname(), userInfo().username]) {
    assert.ok(!text.toLowerCase().includes(secret.toLowerCase()), `le raccourci ne doit pas contenir « ${secret} »`);
  }
});

test('setRelativePath : remplace le seul chemin relatif, garde le reste', { skip: winOnly }, () => {
  const lnk = readFileSync(join(pkg, 'Installer MetroTrack.lnk'));
  const changed = setRelativePath(lnk, '.\\Autre dossier\\X.exe');
  const before = lnkStrings(lnk);
  const after = lnkStrings(changed);
  assert.equal(after.relativePath, '.\\Autre dossier\\X.exe');
  assert.deepEqual({ ...after, relativePath: null }, { ...before, relativePath: null });
  assert.equal(changed.length, lnk.length + 2 * ('.\\Autre dossier\\X.exe'.length - before.relativePath.length));
  assert.throws(() => setRelativePath(Buffer.alloc(10), 'x'), /invalide/);
});

test('isInside et raccourcis prévus (fonctions pures)', () => {
  assert.equal(isInside('C:\\A\\b\\c.exe', 'c:\\a\\B'), true);
  assert.equal(isInside('C:\\A\\b', 'C:\\A\\b'), true);
  assert.equal(isInside('C:\\A\\bc', 'C:\\A\\b'), false);
  assert.equal(isInside('D:\\A\\b', 'C:\\A\\b'), false);
  const specs = shortcutSpecs({
    programDir: 'C:\\P\\MetroTrack', exe: 'C:\\P\\MetroTrack\\MetroTrack.exe',
    shortcuts: { desktop: 'D\\MetroTrack.lnk', menu: 'M\\MetroTrack.lnk', uninstall: 'M\\Désinstaller MetroTrack.lnk', startup: 'M\\Startup\\MetroTrack (serveur).lnk' },
  });
  assert.deepEqual(specs.map((s) => s.arguments), [
    '"C:\\P\\MetroTrack\\app\\tools\\lanceur-app.mjs" --boite-erreur',
    '"C:\\P\\MetroTrack\\app\\tools\\lanceur-app.mjs" --boite-erreur',
    '"C:\\P\\MetroTrack\\app\\tools\\installer.mjs" --desinstaller --interactif',
    '"C:\\P\\MetroTrack\\app\\tools\\lanceur-app.mjs" --serveur-seul --boite-erreur',
  ]);
  assert.ok(specs.every((s) => s.target === 'C:\\P\\MetroTrack\\MetroTrack.exe' && s.icon === 'C:\\P\\MetroTrack\\metrotrack.ico,0'));
});

test('installer puis désinstaller : uniquement dans les dossiers détournés ; données gardées, puis supprimées sur demande', { skip: winOnly, timeout: 120_000 }, async () => {
  const fake = join(base, 'profil');
  const local = join(fake, 'local');
  const roaming = join(fake, 'roaming');
  const desktop = join(fake, 'bureau');
  for (const d of [local, roaming, desktop]) mkdirSync(d, { recursive: true });
  const env = { ...process.env, LOCALAPPDATA: local, APPDATA: roaming, METROTRACK_BUREAU: desktop, METROTRACK_PORT: String(await freePort()) };
  delete env.METROTRACK_DATA;
  const programDir = join(local, 'Programs', 'MetroTrack');
  const dataDir = join(local, 'MetroTrack');
  const menu = join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const run = (exe, script, args) => spawnSync(exe, [script, ...args], { env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  const fromPackage = (args) => run(join(pkg, 'MetroTrack.exe'), join(pkg, 'app', 'tools', 'installer.mjs'), args);
  const fromInstalled = (script, args) => run(join(programDir, 'MetroTrack.exe'), join(programDir, 'app', 'tools', script), args);

  const real = realFolders();
  const realBefore = snapshot(real);

  // Lancé hors du paquet (depuis le dépôt) : refus.
  const wrong = spawnSync(process.execPath, [join(ROOT, 'tools', 'installer.mjs'), '--sans-lancer'], { env, encoding: 'utf8' });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /à lancer depuis le paquet/);
  assert.equal(existsSync(programDir), false);

  // Installation.
  const inst = fromPackage(['--sans-lancer']);
  assert.equal(inst.status, 0, inst.stderr);
  assert.deepEqual(listFiles(programDir), listFiles(pkg).filter((f) => f !== 'Installer MetroTrack.lnk'));
  const exe = join(programDir, 'MetroTrack.exe');
  const shortcuts = readShortcuts(fake).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(shortcuts.map((s) => s.path).sort(), [
    join(desktop, 'MetroTrack.lnk'),
    join(menu, 'Désinstaller MetroTrack.lnk'),
    join(menu, 'MetroTrack.lnk'),
    join(menu, 'Startup', 'MetroTrack (serveur).lnk'),
  ].sort());
  for (const s of shortcuts) {
    assert.equal(s.target, exe, s.path);
    assert.equal(s.workingDirectory, programDir, s.path);
    assert.equal(s.icon, `${join(programDir, 'metrotrack.ico')},0`, s.path);
  }
  assert.match(shortcuts.find((s) => s.path.endsWith('(serveur).lnk')).arguments, /lanceur-app\.mjs" --serveur-seul/);
  assert.equal(existsSync(dataDir), false, 'les données ne sont créées qu\'au premier lancement');

  // Premier lancement (serveur seul) depuis l'installation : données créées au bon endroit.
  const start = fromInstalled('lanceur-app.mjs', ['--serveur-seul']);
  assert.equal(start.status, 0, start.stderr + start.stdout);
  assert.ok(existsSync(join(dataDir, 'config.json')));
  assert.ok(existsSync(join(dataDir, 'tls', 'server.crt')));

  // Un raccourci du même nom qui pointe ailleurs (ex. lanceur de démonstration) : gardé.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '$l = (New-Object -ComObject WScript.Shell).CreateShortcut($env:MT_LNK); $l.TargetPath = $env:ComSpec; $l.Save()'],
  { env: { ...process.env, MT_LNK: join(desktop, 'MetroTrack.lnk') }, windowsHide: true });

  // Désinstallation depuis le paquet : le serveur de l'installation est arrêté, le programme
  // supprimé aussitôt, les données gardées.
  const un = fromPackage(['--desinstaller']);
  assert.equal(un.status, 0, un.stderr);
  assert.match(un.stdout, /raccourcis retirés : 3/);
  assert.match(un.stdout, /raccourcis gardés/);
  assert.match(un.stdout, /Vos données sont conservées/);
  assert.equal(existsSync(programDir), false);
  assert.deepEqual(readShortcuts(fake).map((s) => s.path), [join(desktop, 'MetroTrack.lnk')]);
  assert.ok(existsSync(join(dataDir, 'config.json')), 'données gardées');
  assert.ok(existsSync(join(dataDir, 'metrotrack.db')));
  rmSync(join(desktop, 'MetroTrack.lnk'));

  // Réinstallation (mise à jour) : les données existantes sont reprises telles quelles.
  const port = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).port;
  assert.equal(fromPackage(['--sans-lancer']).status, 0);
  assert.equal(fromInstalled('lanceur-app.mjs', ['--serveur-seul']).status, 0);
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8')).port, port);

  // --tout sans confirmation : refus, rien n'est supprimé.
  const refused = fromInstalled('installer.mjs', ['--desinstaller', '--tout']);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /ajoutez --oui/);
  assert.ok(existsSync(programDir) && existsSync(dataDir));

  // Désinstallation complète depuis le programme installé (raccourci du menu) : suppression
  // différée du programme (l'exécutable en cours ne peut pas être effacé), données supprimées.
  const all = fromInstalled('installer.mjs', ['--desinstaller', '--tout', '--oui']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /données supprimées/);
  assert.match(all.stdout, /sera supprimé dans quelques secondes/);
  assert.equal(existsSync(dataDir), false);
  for (let i = 0; i < 60 && existsSync(programDir); i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal(existsSync(programDir), false, 'programme supprimé après la fin de l\'installateur');
  assert.deepEqual(readShortcuts(fake), []);

  // Le programme existe mais n'est pas MetroTrack : refus, rien n'est modifié.
  mkdirSync(programDir, { recursive: true });
  writeFileSync(join(programDir, 'autre.txt'), 'x');
  const foreign = fromPackage(['--sans-lancer']);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /ne ressemble pas à une installation de MetroTrack/);
  assert.deepEqual(readdirSync(programDir), ['autre.txt']);

  // Les vrais dossiers de l'utilisateur n'ont pas bougé.
  assert.deepEqual(snapshot(real), realBefore);
});
