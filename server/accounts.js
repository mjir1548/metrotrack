// Comptes de l'application depuis l'interface (étape U7, D-026) : premier compte de l'assistant,
// « Réglages › Comptes » (ajouter un collègue, réinitialiser son mot de passe, désactiver un
// compte), « Mon compte » (changer son mot de passe). Aucun rôle (D-010) : tout compte actif peut
// tout faire, y compris gérer les autres comptes.
//
// SÉCURITÉ (à l'attention de l'auditeur) :
//   - le mot de passe n'arrive JAMAIS ici : l'appelant le vérifie (password.js, passwordPolicyError)
//     et le hache (hashPassword, file argon2 bornée) ; ce module ne reçoit que l'empreinte PHC.
//     Ni le mot de passe ni l'empreinte ne sont journalisés : l'audit ne contient que l'identifiant ;
//   - premier compte : l'absence de compte est revérifiée DANS la transaction d'écriture
//     (BEGIN IMMEDIATE, verrou d'écriture pris) et l'insertion elle-même est conditionnelle
//     (INSERT … WHERE NOT EXISTS) : deux soumissions simultanées ne créent qu'un compte ;
//   - l'AUTEUR d'une action sur un autre compte (ajout, réinitialisation, désactivation) est
//     revérifié actif dans la transaction : le hachage argon2 a lieu entre la vérification de la
//     session et l'écriture, et le compte a pu être désactivé entre-temps ('actor_inactive') ;
//   - mot de passe donné par un tiers (compte ajouté ou réinitialisé) : temporaire, à changer à
//     la connexion suivante (must_change_password, migration 009) ; ses sessions sont fermées ;
//   - désactivation : ni soi-même, ni le dernier compte actif (personne ne pourrait plus se
//     connecter) ; les sessions du compte désactivé sont supprimées dans la même transaction ;
//   - identifiant : même règle que user-add et le CHECK de la base (USERNAME_FORMAT).
// Chaque écriture et sa ligne audit_log sont dans UNE même transaction (inTransaction).

import { USERNAME_FORMAT, passwordPolicyError, MIN_PASSWORD_CHARS } from './password.js';
import { inTransaction, audit } from './items.js';
import { sessionTokenHash } from './sessions.js';

export const ACCOUNT_ACTIONS = {
  create: 'user.create',
  deactivate: 'user.deactivate',
  passwordChange: 'user.password_change',
  passwordReset: 'user.password_reset',
};

export const USERNAME_RULE = 'L\'identifiant doit faire 1 à 64 caractères : lettres sans accent, chiffres, point, tiret ou tiret bas (par exemple claire.martin).';
export const DUPLICATE_USERNAME = 'Cet identifiant est déjà utilisé (majuscules et minuscules confondues). Choisissez-en un autre.';

/** Vrai si au moins un compte existe (actif ou non). */
export function hasUsers(db) {
  return db.prepare('SELECT 1 FROM users LIMIT 1').get() !== undefined;
}

/**
 * Règles d'un nouveau mot de passe et de sa confirmation (D-011). Aucun accès à la base.
 * @returns {{password?: string, confirm?: string}} messages d'erreur (objet vide : accepté)
 */
export function validateNewPassword({ password, confirm }) {
  // Règle unique : passwordPolicyError (password.js) ; seul le message est reformulé ici.
  if (typeof password !== 'string' || password === '') return { password: 'Choisissez un mot de passe.' };
  if (passwordPolicyError(password) !== null) {
    const length = [...password.normalize('NFC')].length;
    return {
      password: length < MIN_PASSWORD_CHARS
        ? `Le mot de passe doit faire au moins ${MIN_PASSWORD_CHARS} caractères (${length} saisis). Une courte phrase est plus facile à retenir.`
        : 'Le mot de passe est trop long.',
    };
  }
  if (typeof confirm !== 'string' || password.normalize('NFC') !== confirm.normalize('NFC')) {
    return { confirm: 'Les deux mots de passe ne sont pas identiques. Saisissez-les à nouveau.' };
  }
  return {};
}

/**
 * Règles d'un nouveau compte (identifiant, mot de passe, confirmation). Aucun accès à la base :
 * l'unicité est vérifiée à l'écriture.
 * @returns {{ok: boolean, username: string, errors: {username?: string, password?: string, confirm?: string}}}
 *   username : identifiant à réafficher (saisie bornée à 64 caractères, échappée par le gabarit)
 */
export function validateNewAccount({ username, password, confirm }) {
  const shown = typeof username === 'string' ? [...username.trim()].slice(0, 64).join('') : '';
  const errors = {};
  if (!USERNAME_FORMAT.test(shown) || shown !== username?.trim()) errors.username = USERNAME_RULE;
  Object.assign(errors, validateNewPassword({ password, confirm }));
  return { ok: Object.keys(errors).length === 0, username: shown, errors };
}

/** Vrai si le compte existe et est actif (revérification de l'auteur dans une transaction). */
function isActive(db, id) {
  return db.prepare('SELECT active FROM users WHERE id = ?').get(id)?.active === 1;
}

/**
 * Crée le PREMIER compte, seulement si aucun compte n'existe (vérifié dans la transaction).
 * L'audit est attribué au compte créé lui-même (il n'y a personne d'autre).
 * @returns {'exists'|{id: number}}
 */
export function createFirstAccount(db, username, passwordHash, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    const result = db.prepare(
      'INSERT INTO users (username, password_hash, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)'
    ).run(username, passwordHash, now);
    if (result.changes === 0) return 'exists';
    const id = Number(result.lastInsertRowid);
    audit(db, { at: now, userId: id, action: ACCOUNT_ACTIONS.create, entityId: id, details: { username, first: true } });
    return { id };
  });
}

/** Vrai si ce compte a été créé par l'assistant de premier lancement (audit user.create, first). */
export function isFirstAccount(db, id) {
  return db.prepare(
    "SELECT 1 FROM audit_log WHERE entity_id = ? AND action = ? AND json_extract(details, '$.first') = 1"
  ).get(id, ACCOUNT_ACTIONS.create) !== undefined;
}

/**
 * Crée un compte au nom d'un compte connecté (« Ajouter un collègue »). Le mot de passe, choisi
 * par l'auteur, est temporaire : à changer à la première connexion.
 * @returns {'actor_inactive'|'duplicate'|{id: number}}
 */
export function createAccount(db, actorId, username, passwordHash, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    if (!isActive(db, actorId)) return 'actor_inactive';
    // COLLATE NOCASE sur la colonne : « Claire » et « claire » sont le même identifiant.
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return 'duplicate';
    const id = Number(db.prepare(
      'INSERT INTO users (username, password_hash, created_at, must_change_password) VALUES (?, ?, ?, 1)'
    ).run(username, passwordHash, now).lastInsertRowid);
    audit(db, { at: now, userId: actorId, action: ACCOUNT_ACTIONS.create, entityId: id, details: { username } });
    return { id };
  });
}

/** Comptes pour « Réglages › Comptes » : actifs d'abord, puis par identifiant. Jamais l'empreinte. */
export function listAccounts(db) {
  return db.prepare('SELECT id, username, active, created_at, must_change_password FROM users ORDER BY active DESC, username COLLATE NOCASE').all();
}

/** Compte {id, username, active, created_at} (sans l'empreinte), ou null. */
export function getAccount(db, id) {
  return db.prepare('SELECT id, username, active, created_at FROM users WHERE id = ?').get(id) ?? null;
}

/** Empreinte du mot de passe d'un compte actif (vérification du mot de passe actuel), ou null. */
export function passwordHashOf(db, id) {
  return db.prepare('SELECT password_hash FROM users WHERE id = ? AND active = 1').get(id)?.password_hash ?? null;
}

/**
 * Changement de son propre mot de passe (« Mon compte ») : nouvelle empreinte, indicateur
 * « à changer » remis à 0, AUTRES sessions du compte fermées (celle en cours est gardée).
 * @param {string} keepToken jeton de la session en cours
 * @returns {'inactive'|{sessions: number}}
 */
export function changePassword(db, userId, passwordHash, keepToken, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    const user = db.prepare('SELECT username, active FROM users WHERE id = ?').get(userId);
    if (user?.active !== 1) return 'inactive';
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(passwordHash, userId);
    const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, sessionTokenHash(keepToken)).changes;
    audit(db, { at: now, userId, action: ACCOUNT_ACTIONS.passwordChange, entityId: userId, details: { username: user.username } });
    return { sessions: Number(sessions) };
  });
}

/**
 * Réinitialisation du mot de passe d'un AUTRE compte actif (« Réglages › Comptes ») : mot de
 * passe temporaire, à changer à la connexion suivante ; toutes ses sessions sont fermées.
 * @returns {'actor_inactive'|'no_user'|'self'|'inactive'|{username: string}}
 */
export function resetPassword(db, actorId, targetId, passwordHash, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    if (!isActive(db, actorId)) return 'actor_inactive';
    const target = db.prepare('SELECT id, username, active FROM users WHERE id = ?').get(targetId);
    if (!target) return 'no_user';
    if (target.id === actorId) return 'self';
    if (target.active !== 1) return 'inactive';
    db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(passwordHash, target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    audit(db, { at: now, userId: actorId, action: ACCOUNT_ACTIONS.passwordReset, entityId: target.id, details: { username: target.username } });
    return { username: target.username };
  });
}

/**
 * Désactive un compte autre que le sien et ferme ses sessions. Refus (rien n'est écrit) :
 * 'actor_inactive' (auteur désactivé entre-temps), 'no_user' (inconnu), 'self' (son propre
 * compte), 'inactive' (déjà désactivé), 'last' (dernier compte actif : par construction
 * impossible si l'auteur est actif, gardé comme filet).
 * @returns {'actor_inactive'|'no_user'|'self'|'inactive'|'last'|{username: string, sessions: number}}
 */
export function deactivateAccount(db, actorId, targetId, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    const target = db.prepare('SELECT id, username, active FROM users WHERE id = ?').get(targetId);
    if (!target) return 'no_user';
    if (target.id === actorId) return 'self';
    if (target.active !== 1) return 'inactive';
    if (db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').get().n <= 1) return 'last';
    if (!isActive(db, actorId)) return 'actor_inactive';
    db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(target.id);
    const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id).changes;
    audit(db, { at: now, userId: actorId, action: ACCOUNT_ACTIONS.deactivate, entityId: target.id, details: { username: target.username } });
    return { username: target.username, sessions: Number(sessions) };
  });
}
