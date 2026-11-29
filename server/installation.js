// Code d'installation à usage unique (étape U7, revue de sécurité I1).
//
// SÉCURITÉ (à l'attention de l'auditeur) : la boucle locale seule ne suffit pas à réserver la
// création du premier compte à l'installateur (tout programme ou toute session du PC peut joindre
// 127.0.0.1). Au démarrage, s'il n'existe aucun compte, le serveur tire donc un code aléatoire,
// gardé en mémoire, et le transmet par des canaux réservés à qui administre le PC :
//   - son journal (console du service, lanceur.log) ;
//   - le fichier code-installation.txt à côté de la configuration (droits du seul propriétaire),
//     supprimé dès que le premier compte est créé (server/main.js).
// Le lanceur (tools/lanceur.mjs) lit ce fichier et ouvre /bienvenue?code=… : l'installateur n'a
// rien à taper. Le code n'est jamais affiché par l'interface.
//
// Format : 12 caractères d'un alphabet de 31 sans caractères ambigus (ni 0/O, ni 1/I/L), groupés
// par 4 (« K7QM-3ZTX-8HDA ») : environ 59 bits, tirés du CSPRNG. Même à mille essais par seconde
// sur la boucle locale (la seule acceptée), il faudrait des millions d'années pour le deviner.
// Comparaison en temps constant ; la saisie est normalisée (majuscules, espaces et tirets ignorés).

import { randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LENGTH = 12;
export const SETUP_CODE_FILE = 'code-installation.txt';
// Forme écrite (groupée) : seule forme acceptée dans le fichier par le lanceur.
export const SETUP_CODE_FORMAT = /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/;

/** Nouveau code, groupé par 4 (« XXXX-XXXX-XXXX »). */
export function newSetupCode() {
  let raw = '';
  for (let i = 0; i < LENGTH; i++) raw += ALPHABET[randomInt(ALPHABET.length)]; // CSPRNG, sans biais
  return raw.match(/.{4}/g).join('-');
}

/** Saisie normalisée : majuscules, sans espaces ni tirets ; '' si ce n'est pas une chaîne courte. */
function normalized(value) {
  if (typeof value !== 'string' || value.length > 64) return '';
  return value.toUpperCase().replace(/[\s-]/g, '');
}

/** Vrai si `given` correspond au code attendu (comparaison en temps constant). */
export function setupCodeMatches(expected, given) {
  if (typeof expected !== 'string' || expected === '') return false;
  const a = Buffer.from(normalized(expected), 'utf8');
  const b = Buffer.from(normalized(given), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
