// Réglages du site (étape U7, D-026) : aujourd'hui, seulement le nom du lieu (« Laboratoire
// Lyon-Gerland »), affiché dans la barre et sur l'accueil. Table settings, migration 008.
//
// JOURNAL : chaque changement et sa ligne audit_log (« settings.update », avant/après) sont dans
// UNE même transaction (inTransaction, server/items.js). Une soumission sans changement n'écrit rien.
// Nettoyage : celui des autres noms (cleanLine, hasVisibleChar), sans copie.

import { cleanLine, hasVisibleChar, inTransaction, audit } from './items.js';

// Borne en unités UTF-16 (text.length), comme l'attribut HTML maxlength ; même valeur que les
// noms de postes et de lecteurs. Le CHECK de la migration 008 est le filet.
export const MAX_SITE_NAME_CHARS = 100;
export const SETTINGS_ACTION = 'settings.update';
const SITE_NAME_KEY = 'site_name';

/**
 * Nettoie et valide un nom de site : facultatif (vide = aucun nom), une ligne, au moins un
 * caractère visible s'il n'est pas vide, MAX_SITE_NAME_CHARS au plus.
 * @returns {{ok: boolean, name: string, error: string|null}} name : saisie nettoyée (à réafficher)
 */
export function validateSiteName(value) {
  const name = cleanLine(value);
  let error = null;
  if (name !== '' && !hasVisibleChar(name)) error = 'Le nom doit contenir au moins une lettre, un chiffre ou un signe visible, ou rester vide.';
  else if (name.length > MAX_SITE_NAME_CHARS) error = `Le nom ne doit pas dépasser ${MAX_SITE_NAME_CHARS} caractères (${name.length} saisis).`;
  return { ok: error === null, name, error };
}

/** Nom du site, ou '' s'il n'a pas été donné. */
export function getSiteName(db) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(SITE_NAME_KEY)?.value ?? '';
}

/**
 * Enregistre le nom du site (déjà validé par validateSiteName ; '' : supprime le nom).
 * @returns {{changed: boolean}}
 */
export function setSiteName(db, userId, name, now = new Date().toISOString()) {
  return inTransaction(db, () => {
    const before = getSiteName(db);
    if (before === name) return { changed: false };
    if (name === '') db.prepare('DELETE FROM settings WHERE key = ?').run(SITE_NAME_KEY);
    else db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(SITE_NAME_KEY, name);
    audit(db, { at: now, userId, action: SETTINGS_ACTION, entityId: null, details: { key: SITE_NAME_KEY, before, after: name } });
    return { changed: true };
  });
}
