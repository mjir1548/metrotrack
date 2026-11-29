// Étape U7 : données et règles, sans serveur. Migration 008 (settings), nom du site
// (validation, enregistrement, audit), comptes (règles, premier compte atomique, ajout,
// désactivation et ses garde-fous), boucle locale, abandon d'un hachage (client parti).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.js';
import { validateSiteName, getSiteName, setSiteName, MAX_SITE_NAME_CHARS } from '../server/settings.js';
import {
  hasUsers, validateNewAccount, validateNewPassword, createFirstAccount, isFirstAccount, createAccount, listAccounts, deactivateAccount,
  resetPassword, changePassword, passwordHashOf, USERNAME_RULE,
} from '../server/accounts.js';
import { newSetupCode, setupCodeMatches, SETUP_CODE_FORMAT } from '../server/installation.js';
import { hashPassword, argon2Stats } from '../server/password.js';
import { createSession, findSession } from '../server/sessions.js';
import { isLoopback, MAX_WIZARD_ROWS } from '../server/web.js';

const NOW = '2026-11-29T10:00:00.000Z';
const ZWSP = String.fromCodePoint(0x200B); // espace sans chasse (invisible)
const RLO = String.fromCodePoint(0x202E); // forçage droite-à-gauche (bidi)
const E_ACUTE_DECOMPOSED = `e${String.fromCodePoint(0x301)}`;

const fresh = () => openDb(':memory:');
const auditRows = (db, action) => db.prepare('SELECT user_id, entity_id, details FROM audit_log WHERE action = ? ORDER BY id').all(action);

test('migration 008 : table settings (clé fermée, valeur bornée à 100), version 9 (avec 009), aucune ligne au départ', () => {
  const db = fresh();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 9);
  assert.deepEqual(db.prepare('SELECT * FROM settings').all(), []);
  db.prepare("INSERT INTO settings (key, value) VALUES ('site_name', ?)").run('x'.repeat(100));
  assert.throws(() => db.prepare("INSERT INTO settings (key, value) VALUES ('autre', 'x')").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE settings SET value = ? WHERE key = 'site_name'").run('x'.repeat(101)), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO settings (key, value) VALUES ('site_name', 'y')").run(), /UNIQUE|PRIMARY/);
  db.close();
});

test('nom du site : nettoyé comme les autres noms (une ligne, NFC, invisibles et bidi retirés), facultatif, borné', () => {
  assert.deepEqual(validateSiteName('  Laboratoire\nLyon-Gerland  '), { ok: true, name: 'Laboratoire Lyon-Gerland', error: null });
  assert.equal(validateSiteName(`Lab${ZWSP}o ${RLO}Lyon`).name, 'Labo Lyon');
  assert.equal(validateSiteName(`Cr${E_ACUTE_DECOMPOSED}teil`).name, 'Créteil'.normalize('NFC'));
  assert.deepEqual(validateSiteName(''), { ok: true, name: '', error: null });
  assert.deepEqual(validateSiteName(undefined), { ok: true, name: '', error: null });
  assert.equal(validateSiteName('x'.repeat(MAX_SITE_NAME_CHARS)).ok, true);
  const long = validateSiteName('x'.repeat(MAX_SITE_NAME_CHARS + 1));
  assert.equal(long.ok, false);
  assert.match(long.error, /100 caractères \(101 saisis\)/);
  // Un nom fait seulement de caractères sans glyphe (remplissage hangul) n'est pas un nom.
  assert.equal(validateSiteName(String.fromCodePoint(0x3164, 0x3164)).ok, false);
});

test('nom du site : enregistrement, audit avant/après, sans écriture si inchangé, suppression par une chaîne vide', () => {
  const db = fresh();
  db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'claire', 'x', ?)").run(NOW);
  assert.equal(getSiteName(db), '');
  assert.deepEqual(setSiteName(db, 1, 'Labo A', NOW), { changed: true });
  assert.equal(getSiteName(db), 'Labo A');
  assert.deepEqual(setSiteName(db, 1, 'Labo A', NOW), { changed: false });
  assert.deepEqual(setSiteName(db, 1, 'Labo B', NOW), { changed: true });
  assert.deepEqual(setSiteName(db, 1, '', NOW), { changed: true });
  assert.equal(getSiteName(db), '');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settings').get().n, 0);
  const rows = auditRows(db, 'settings.update');
  assert.deepEqual(rows.map((r) => JSON.parse(r.details)), [
    { key: 'site_name', before: '', after: 'Labo A' },
    { key: 'site_name', before: 'Labo A', after: 'Labo B' },
    { key: 'site_name', before: 'Labo B', after: '' },
  ]);
  assert.ok(rows.every((r) => r.user_id === 1 && r.entity_id === null));
  db.close();
});

test('nouveau compte : identifiant au format de user-add, mot de passe de 12 caractères au moins, confirmation identique', () => {
  const ok = validateNewAccount({ username: ' claire.martin ', password: 'une phrase longue', confirm: 'une phrase longue' });
  assert.deepEqual(ok, { ok: true, username: 'claire.martin', errors: {} });
  for (const username of ['claire martin', 'clàire', '', 'a'.repeat(65), 'x<y', undefined]) {
    const result = validateNewAccount({ username, password: 'une phrase longue', confirm: 'une phrase longue' });
    assert.equal(result.errors.username, USERNAME_RULE, String(username));
    assert.ok(result.username.length <= 64);
  }
  const short = validateNewAccount({ username: 'a', password: 'court', confirm: 'court' });
  assert.match(short.errors.password, /au moins 12 caractères \(5 saisis\)/);
  assert.equal(short.errors.confirm, undefined); // un seul message à la fois pour le mot de passe
  assert.match(validateNewAccount({ username: 'a', password: '', confirm: '' }).errors.password, /Choisissez un mot de passe/);
  assert.match(validateNewAccount({ username: 'a', password: 'x'.repeat(1025), confirm: 'x'.repeat(1025) }).errors.password, /trop long/);
  // Longueur en caractères (points de code) : 12 émojis suffisent, 11 non.
  const emoji = String.fromCodePoint(0x1F600);
  assert.equal(validateNewAccount({ username: 'a', password: emoji.repeat(12), confirm: emoji.repeat(12) }).ok, true);
  assert.ok(validateNewAccount({ username: 'a', password: emoji.repeat(11), confirm: emoji.repeat(11) }).errors.password);
  const differ = validateNewAccount({ username: 'a', password: 'une phrase longue', confirm: 'une phrase longuE' });
  assert.match(differ.errors.confirm, /pas identiques/);
  assert.match(validateNewAccount({ username: 'a', password: 'une phrase longue' }).errors.confirm, /pas identiques/);
  // Même mot de passe saisi précomposé ou décomposé (NFC, comme le hachage) : identiques.
  const nfc = `mot de passe ${E_ACUTE_DECOMPOSED}t${E_ACUTE_DECOMPOSED}`;
  assert.equal(validateNewAccount({ username: 'a', password: nfc, confirm: nfc.normalize('NFC') }).ok, true);
});

test('premier compte : créé seulement si aucun compte n\'existe ; audit sans empreinte ; second appel refusé', () => {
  const db = fresh();
  assert.equal(hasUsers(db), false);
  const first = createFirstAccount(db, 'claire', '$argon2id$empreinte', NOW);
  assert.equal(typeof first.id, 'number');
  assert.equal(hasUsers(db), true);
  assert.equal(createFirstAccount(db, 'bob', '$argon2id$autre', NOW), 'exists');
  assert.deepEqual(db.prepare('SELECT username FROM users').all().map((r) => r.username), ['claire']);
  const [row] = auditRows(db, 'user.create');
  assert.deepEqual(JSON.parse(row.details), { username: 'claire', first: true });
  assert.equal(row.user_id, first.id);
  assert.ok(!row.details.includes('argon2'));
  // Un compte désactivé compte aussi : l'assistant ne rouvre pas.
  db.prepare('UPDATE users SET active = 0').run();
  assert.equal(hasUsers(db), true);
  assert.equal(createFirstAccount(db, 'bob', 'x', NOW), 'exists');
  db.close();
});

test('ajout d\'un collègue : identifiant unique sans tenir compte de la casse, audit au nom de l\'auteur', () => {
  const db = fresh();
  const { id: claire } = createFirstAccount(db, 'claire', 'x', NOW);
  const bob = createAccount(db, claire, 'bob', '$argon2id$h', NOW);
  assert.equal(typeof bob.id, 'number');
  assert.equal(createAccount(db, claire, 'BOB', 'y', NOW), 'duplicate');
  assert.equal(createAccount(db, claire, 'Claire', 'y', NOW), 'duplicate');
  const rows = auditRows(db, 'user.create');
  assert.equal(rows.length, 2);
  assert.deepEqual(JSON.parse(rows[1].details), { username: 'bob' });
  assert.equal(rows[1].user_id, claire);
  assert.equal(rows[1].entity_id, bob.id);
  // La liste ne contient jamais l'empreinte.
  assert.deepEqual(Object.keys(listAccounts(db)[0]).sort(), ['active', 'created_at', 'id', 'must_change_password', 'username']);
  db.close();
});

test('désactivation : jamais soi-même ni le dernier compte actif ; sessions supprimées ; audit', () => {
  const db = fresh();
  const { id: claire } = createFirstAccount(db, 'claire', 'x', NOW);
  const { id: bob } = createAccount(db, claire, 'bob', 'x', NOW);
  const bobToken = createSession(db, bob);
  assert.ok(findSession(db, bobToken));
  assert.equal(deactivateAccount(db, claire, claire, NOW), 'self');
  assert.equal(deactivateAccount(db, claire, 999, NOW), 'no_user');
  assert.deepEqual(deactivateAccount(db, claire, bob, NOW), { username: 'bob', sessions: 1 });
  assert.equal(findSession(db, bobToken), null);
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(bob).active, 0);
  assert.equal(deactivateAccount(db, claire, bob, NOW), 'inactive');
  // Dernier compte actif : refusé même si l'auteur (désactivé entre-temps) le demande.
  assert.equal(deactivateAccount(db, bob, claire, NOW), 'last');
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(claire).active, 1);
  const rows = auditRows(db, 'user.deactivate');
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].details), { username: 'bob' });
  assert.equal(rows[0].user_id, claire);
  db.close();
});

test('boucle locale : seules 127.0.0.1, ::1 et ::ffff:127.0.0.1 ; tout le reste refusé', () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopback(address), true, address);
  for (const address of ['127.0.0.2', '192.168.1.10', '::ffff:192.168.1.10', '10.0.0.1', '0.0.0.0', '::', 'localhost', ' 127.0.0.1', '', undefined, null]) {
    assert.equal(isLoopback(address), false, String(address));
  }
  assert.equal(MAX_WIZARD_ROWS, 30);
});

test('hachage abandonné si le client est parti (skip) : aucun calcul lancé, résultat null', async () => {
  const before = argon2Stats().started;
  assert.equal(await hashPassword('une phrase longue', { skip: () => true }), null);
  assert.equal(argon2Stats().started, before);
  assert.match(await hashPassword('une phrase longue'), /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
});

// ---------------------------------------------------------------- aller-retour 2

test('migration 009 : must_change_password (0 par défaut, 0 ou 1 seulement)', () => {
  const db = fresh();
  db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES ('a', 'x', ?)").run(NOW);
  assert.equal(db.prepare('SELECT must_change_password FROM users').get().must_change_password, 0);
  assert.throws(() => db.prepare('UPDATE users SET must_change_password = 2').run(), /CHECK/);
  db.close();
});

test('compte ajouté par un collègue : mot de passe temporaire ; auteur désactivé entre-temps → rien n\'est créé', () => {
  const db = fresh();
  const { id: claire } = createFirstAccount(db, 'claire', 'x', NOW);
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(claire).must_change_password, 0);
  const { id: bob } = createAccount(db, claire, 'bob', 'x', NOW);
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(bob).must_change_password, 1);
  assert.equal(isFirstAccount(db, claire), true);
  assert.equal(isFirstAccount(db, bob), false);
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(bob);
  assert.equal(createAccount(db, bob, 'mallory', 'x', NOW), 'actor_inactive');
  assert.equal(resetPassword(db, bob, claire, 'y', NOW), 'actor_inactive');
  assert.equal(createAccount(db, 999, 'mallory', 'x', NOW), 'actor_inactive');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'mallory'").get().n, 0);
  db.close();
});

test('désactivation : auteur désactivé entre-temps → refusé, rien n\'est écrit', () => {
  const db = fresh();
  const { id: a } = createFirstAccount(db, 'a', 'x', NOW);
  const { id: b } = createAccount(db, a, 'b', 'x', NOW);
  const { id: c } = createAccount(db, a, 'c', 'x', NOW);
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(a);
  assert.equal(deactivateAccount(db, a, b, NOW), 'actor_inactive');
  assert.equal(db.prepare('SELECT active FROM users WHERE id = ?').get(b).active, 1);
  assert.deepEqual(deactivateAccount(db, c, b, NOW), { username: 'b', sessions: 0 });
  db.close();
});

test('réinitialisation : autre compte actif seulement ; temporaire ; sessions fermées ; audit sans secret', () => {
  const db = fresh();
  const { id: claire } = createFirstAccount(db, 'claire', 'x', NOW);
  const { id: bob } = createAccount(db, claire, 'bob', 'x', NOW);
  db.prepare('UPDATE users SET must_change_password = 0 WHERE id = ?').run(bob);
  const bobToken = createSession(db, bob);
  assert.equal(resetPassword(db, claire, claire, 'h', NOW), 'self');
  assert.equal(resetPassword(db, claire, 999, 'h', NOW), 'no_user');
  assert.deepEqual(resetPassword(db, claire, bob, '$argon2id$nouvelle', NOW), { username: 'bob' });
  const row = db.prepare('SELECT password_hash, must_change_password FROM users WHERE id = ?').get(bob);
  assert.deepEqual({ ...row }, { password_hash: '$argon2id$nouvelle', must_change_password: 1 });
  assert.equal(findSession(db, bobToken), null);
  const audit = db.prepare("SELECT user_id, entity_id, details FROM audit_log WHERE action = 'user.password_reset'").get();
  assert.deepEqual({ ...audit, details: JSON.parse(audit.details) }, { user_id: claire, entity_id: bob, details: { username: 'bob' } });
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(bob);
  assert.equal(resetPassword(db, claire, bob, 'h', NOW), 'inactive');
  db.close();
});

test('changement de son mot de passe : indicateur remis à 0, autres sessions fermées, la sienne gardée ; audit', () => {
  const db = fresh();
  const { id: claire } = createFirstAccount(db, 'claire', 'x', NOW);
  const { id: bob } = createAccount(db, claire, 'bob', 'x', NOW);
  const mine = createSession(db, bob);
  const other = createSession(db, bob);
  assert.equal(findSession(db, mine).mustChange, true);
  assert.equal(passwordHashOf(db, bob), 'x');
  assert.deepEqual(changePassword(db, bob, '$argon2id$neuf', mine, NOW), { sessions: 1 });
  assert.equal(findSession(db, mine).mustChange, false);
  assert.equal(findSession(db, other), null);
  assert.equal(passwordHashOf(db, bob), '$argon2id$neuf');
  const audit = db.prepare("SELECT user_id, details FROM audit_log WHERE action = 'user.password_change'").get();
  assert.deepEqual({ user_id: audit.user_id, details: JSON.parse(audit.details) }, { user_id: bob, details: { username: 'bob' } });
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(bob);
  assert.equal(changePassword(db, bob, 'h', mine, NOW), 'inactive');
  assert.equal(passwordHashOf(db, bob), null);
  db.close();
});

test('nouveau mot de passe : mêmes règles que pour un compte (longueur, confirmation)', () => {
  assert.deepEqual(validateNewPassword({ password: 'une phrase longue', confirm: 'une phrase longue' }), {});
  assert.match(validateNewPassword({ password: 'court', confirm: 'court' }).password, /au moins 12/);
  assert.match(validateNewPassword({ password: 'une phrase longue', confirm: 'autre' }).confirm, /pas identiques/);
});

test('code d\'installation : 12 caractères sans ambiguïté, groupés ; comparaison tolérante à la casse et aux tirets, stricte sinon', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const code = newSetupCode();
    assert.match(code, SETUP_CODE_FORMAT);
    assert.doesNotMatch(code, /[01IOL]/);
    seen.add(code);
  }
  assert.equal(seen.size, 200);
  const code = 'K7QM-3ZTX-8HDA';
  for (const ok of [code, 'k7qm-3ztx-8hda', 'K7QM3ZTX8HDA', ' K7QM 3ZTX 8HDA ']) assert.equal(setupCodeMatches(code, ok), true, ok);
  for (const ko of ['K7QM-3ZTX-8HDB', 'K7QM-3ZTX-8HD', '', null, undefined, 42, 'x'.repeat(65), `${code}A`]) assert.equal(setupCodeMatches(code, ko), false, String(ko));
  // Aucun code (déjà utilisé) : rien ne correspond, pas même une chaîne vide.
  for (const expected of [null, '']) assert.equal(setupCodeMatches(expected, ''), false);
});
