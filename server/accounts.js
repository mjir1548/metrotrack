// Comptes de l'application depuis l'interface (étape U7, D-026) : premier compte de l'assistant,
// « Réglages › Comptes » (ajouter un collègue, désactiver un compte). Aucun rôle (D-010) : tout
// compte actif peut tout faire, y compris ajouter et désactiver d'autres comptes.
//
// SÉCURITÉ (à l'attention de l'auditeur) :
//   - le mot de passe n'arrive JAMAIS ici : l'appelant le vérifie (password.js, passwordPolicyError)
//     et le hache (hashPassword, file argon2 bornée) ; ce module ne reçoit que l'empreinte PHC.
//     Ni le mot de passe ni l'empreinte ne sont journalisés : l'audit ne contient que l'identifiant ;
//   - premier compte : l'absence de compte est revérifiée DANS la transaction d'écriture
//     (BEGIN IMMEDIATE, verrou d'écriture pris) et l'insertion elle-même est conditionnelle
//     (INSERT … WHERE NOT EXISTS) : deux soumissions simultanées ne créent qu'un compte ;
//   - désactivation : ni soi-même, ni le dernier compte actif (personne ne pourrait plus se
//     connecter) ; les sessions du compte désactivé sont supprimées dans la même transaction ;
//   - identifiant : même règle que user-add et le CHECK de la base (USERNAME_FORMAT).
// Chaque écriture et sa ligne audit_log sont dans UNE même transaction (inTransaction).

import { USERNAME_FORMAT, passwordPolicyError, MIN_PASSWORD_CHARS } from './password.js';
import { inTransaction, audit } from './items.js';

export const ACCOUNT_ACTIONS = { create: 'user.create', deactivate: 'user.deactivate' };

export const USERNAME_RULE = 'L\'identifiant doit faire 1 à 64 caractères : lettres sans accent, chiffres, point, tiret ou tiret bas (par exemple claire.martin).';
export const DUPLICATE_USERNAME = 'Cet identifiant est déjà utilisé (majuscules et minuscules confondues). Choisissez-en un autre.';

/** Vrai si au moins un compte existe (actif ou non). */
export function hasUsers(db) {
  return db.prepare('SELECT 1 FROM users LIMIT 1').get() !== undefined;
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
  // Règle unique : passwordPolicyError (password.js, D-011) ; seul le message est reformulé ici.
  if (typeof password !== 'string' || password === '') errors.password = 'Choisissez un mot de passe.';
  else if (passwordPolicyError(password) !== null) {
    const length = [...password.normalize('NFC')].length;
    errors.password = length < MIN_PASSWORD_CHARS
      ? `Le mot de passe doit faire au moins ${MIN_PASSWORD_CHARS} caractères (${length} saisis). Une courte phrase est plus facile à retenir.`
      : 'Le mot de passe est trop long.';
  } else if (typeof confirm !== 'string' || password.normalize('NFC') !== confirm.normalize('NFC')) {
    errors.confirm = 'Les deux mots de passe ne sont pas identiques. Saisissez-les à nouveau.';
  }
  return { ok: Object.keys(errors).length === 0, username: shown, errors };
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

/**
 * Crée un compte au nom d'un compte connecté (« Ajouter un collègue »).
 * @returns {'duplicate'|{id: number}}
 */
export function createAccount(db, actorId, username, passwordHash, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    // COLLATE NOCASE sur la colonne : « Claire » et « claire » sont le même identifiant.
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return 'duplicate';
    const id = Number(db.prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)').run(username, passwordHash, now).lastInsertRowid);
    audit(db, { at: now, userId: actorId, action: ACCOUNT_ACTIONS.create, entityId: id, details: { username } });
    return { id };
  });
}

/** Comptes pour « Réglages › Comptes » : actifs d'abord, puis par identifiant. Jamais l'empreinte. */
export function listAccounts(db) {
  return db.prepare('SELECT id, username, active, created_at FROM users ORDER BY active DESC, username COLLATE NOCASE').all();
}

/** Compte {id, username, active} (sans l'empreinte), ou null. */
export function getAccount(db, id) {
  return db.prepare('SELECT id, username, active, created_at FROM users WHERE id = ?').get(id) ?? null;
}

/**
 * Désactive un compte autre que le sien et ferme ses sessions. Refus (rien n'est écrit) :
 * 'no_user' (inconnu), 'self' (son propre compte), 'inactive' (déjà désactivé), 'last' (dernier
 * compte actif : par construction impossible si l'auteur est actif, gardé comme filet).
 * @returns {'no_user'|'self'|'inactive'|'last'|{username: string, sessions: number}}
 */
export function deactivateAccount(db, actorId, targetId, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    const target = db.prepare('SELECT id, username, active FROM users WHERE id = ?').get(targetId);
    if (!target) return 'no_user';
    if (target.id === actorId) return 'self';
    if (target.active !== 1) return 'inactive';
    if (db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').get().n <= 1) return 'last';
    db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(target.id);
    const sessions = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id).changes;
    audit(db, { at: now, userId: actorId, action: ACCOUNT_ACTIONS.deactivate, entityId: target.id, details: { username: target.username } });
    return { username: target.username, sessions: Number(sessions) };
  });
}
