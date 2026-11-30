// Inventaire en lecture : liste avec recherche, fiche d'un objet (sa frise : server/timeline.js).
// La localisation n'est jamais stockée : elle est lue dans la vue item_locations (D-006).
// Toutes les requêtes sont paramétrées : aucune donnée n'est concaténée dans le SQL.

import { isSameDay } from './dates.js';

export const MAX_QUERY_CHARS = 100;
// Nombre maximal de scans examinés par objet pour trouver son heure d'arrivée (withLocations).
// Borne le coût d'un affichage quelle que soit la longueur de la série au même endroit : au
// pire environ 2 × 2 000 entrées d'index par objet concerné (moins d'1 ms). 2 000 scans
// couvrent largement un usage normal (plusieurs scans par jour pendant des mois) ; au-delà,
// l'affichage indique « depuis au moins ».
export const MAX_RUN_SCANS = 2000;

// Tri alphabétique français insensible à la casse et aux accents (« étuve » avec « Étuve »,
// avant « Four ») ; numeric : « Poste 2 » avant « Poste 10 ».
export const collator = new Intl.Collator('fr-FR', { sensitivity: 'base', numeric: true });

// Identifiant de fiche dans l'URL : entier strictement positif, 16 chiffres au plus, sans
// zéro initial ni signe. Tout le reste (vide, « 1.5 », « 0x1 », « 1e3 », encodé...) est refusé.
const ITEM_ID_FORMAT = /^[1-9][0-9]{0,15}$/;

/** Texte d'URL → identifiant (BigInt, exact au-delà de 2^53), ou null si le format est invalide. */
export function parseItemId(text) {
  return typeof text === 'string' && ITEM_ID_FORMAT.test(text) ? BigInt(text) : null;
}

// UID de puce NFC : 8, 14 ou 20 caractères hexadécimaux en MAJUSCULES (puces de 4, 7 ou
// 10 octets), le format stocké dans scans et items (CHECK des migrations 001 et 004).
export const UID_FORMAT = /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/;

/**
 * Segment d'URL → UID, ou null. SÉCURITÉ : aucune normalisation. Le segment est comparé tel
 * qu'il est reçu, sans décodage %XX (server/http.js ne décode pas le chemin) ni passage en
 * majuscules : un UID n'a qu'une seule représentation acceptée, celle des liens produits par
 * l'application. Minuscules, séparateurs, encodages (%34, %00...), espaces, longueurs autres
 * que 8, 14 ou 20 : refusés (404 pour l'appelant).
 */
export function parseUid(text) {
  return typeof text === 'string' && UID_FORMAT.test(text) ? text : null;
}

// Caractères retirés de la saisie (recherche, et nom, clés et valeurs des fiches) avant usage
// et avant tout réaffichage :
// - contrôles C0 (dont NUL), DEL, contrôles C1 ;
// - mise en forme bidirectionnelle (U+202A à U+202E, U+2066 à U+2069, marques U+200E et U+200F,
//   marque arabe U+061C), qui pourraient inverser visuellement le texte affiché ;
// - invisibles : espace sans chasse U+200B, indicateur d'ordre U+FEFF, trait d'union
//   conditionnel U+00AD, séparateurs de ligne et de paragraphe U+2028 et U+2029. Ils
//   permettraient deux noms identiques à l'œil mais différents (ou un nom vide en apparence).
// U+200C et U+200D (antiliant, liant) sont GARDÉS : légitimes dans certaines langues et emoji.
export const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g;

// Suite de blancs Unicode dans une saisie sur une ligne → UNE espace ordinaire. Sans cela,
// « Poste   2 », ou « Poste 2 » écrit avec une espace insécable (U+00A0, U+202F, U+2007),
// s'afficheraient comme « Poste 2 » tout en échappant au contrôle des doublons (noms de
// poste, clés de propriété). \s couvre déjà tous les blancs Unicode ; les trois espaces
// insécables sont listées en plus, pour l'auditeur. Les notes et descriptions (plusieurs
// lignes, cleanNotes) ne sont pas concernées. Partagée par cleanLine (items.js) et la
// recherche (normalizeQuery) : « Poste  2 » cherche « Poste 2 ».
// ATTENTION : expression avec le drapeau /g. Sûre avec .replace() (qui repart toujours du
// début), mais à NE PAS utiliser avec .test() ni .exec() : ces méthodes mémorisent la position
// de la dernière correspondance (lastIndex) d'un appel à l'autre, et un second appel pourrait
// alors échouer à tort. Même règle pour CONTROL_CHARS ci-dessus.
export const LINE_BLANKS = /[\s\u00A0\u2007\u202F]+/g;

/**
 * Saisie de recherche : caractères de contrôle retirés, suites de blancs réduites à une
 * espace (LINE_BLANKS), espaces de bord retirés, limitée à
 * MAX_QUERY_CHARS caractères (points de code : pas d'unité UTF-16 coupée en deux). Une saisie
 * dont la forme de comparaison est vide (accent combinant isolé, par exemple) est traitée
 * comme une recherche vide : tout l'inventaire, champ vide.
 */
export function normalizeQuery(value) {
  if (typeof value !== 'string') return '';
  const query = [...value.replace(CONTROL_CHARS, '').replace(LINE_BLANKS, ' ').trim()].slice(0, MAX_QUERY_CHARS).join('').trim();
  return fold(query).trim() === '' ? '' : query;
}

/**
 * Forme de comparaison d'un texte : minuscules, sans diacritiques (« Étuve », « ÉTUVE »,
 * « etuve » → « etuve »). NFD sépare les lettres de leurs accents, qui sont ensuite retirés.
 */
export function fold(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
}

/**
 * Fragment d'UID cherché : majuscules, sans espaces, deux-points ni tirets (« 04:a1-b2 » →
 * « 04A1B2 »). Il faut qu'il soit hexadécimal, d'au moins 4 caractères, et qu'il contienne un
 * chiffre OU ait la longueur d'un UID complet (8, 14 ou 20 : « DEADBEEF »). Sinon null : la
 * recherche porte sur le nom seulement. Ainsi « de », « a », mais aussi des mots entièrement
 * hexadécimaux comme « face » ou « decade », ne font pas remonter d'UID par hasard.
 */
export function uidFragment(query) {
  const compact = query.toUpperCase().replace(/[\s:-]/g, '');
  if (!/^[0-9A-F]{4,}$/.test(compact)) return null;
  return /[0-9]/.test(compact) || [8, 14, 20].includes(compact.length) ? compact : null;
}

/**
 * Clause WITH qui définit la table « locations » : la localisation actuelle de chaque objet
 * localisé (vue item_locations, D-006), complétée de son HEURE D'ARRIVÉE à cet emplacement.
 * Colonnes : item_id, station_id, at, source, reader_id, arrived_at, arrived_at_bounded,
 * arrival_source.
 *   - arrival_source : nature de l'événement d'ARRIVÉE, 'scan' ou 'manual' (correction) ;
 *   - arrived_at_bounded : 1 si la remontée a atteint MAX_RUN_SCANS (voir plus bas) ; l'objet
 *     est alors à cet emplacement depuis AU MOINS arrived_at. Sinon 0, et arrived_at est exact.
 *
 * Rien n'est stocké (D-006) : tout est recalculé depuis le journal des scans et les
 * corrections manuelles.
 *
 * Événements d'un objet : les scans de sa puce ACTUELLE (comme la vue) et ses corrections
 * manuelles. Ils sont rangés dans l'ordre de la vue : heure, puis, à heure égale, le scan avant
 * la correction (la correction l'emporte dans la vue), puis l'id. Pour comparer deux événements
 * de tables différentes, chacun reçoit une clé textuelle qui suit cet ordre :
 *   « heure|0|id » pour un scan, « heure|1|id » pour une correction, id sur 19 chiffres.
 * (Les heures sont toutes au format ISO 8601 UTC à la milliseconde du serveur : leur ordre
 * alphabétique est l'ordre chronologique, comme dans la vue elle-même.)
 *
 * Emplacement actuel : celui du dernier événement (la vue, inchangée).
 * Heure d'arrivée : heure du PREMIER événement de la dernière série ininterrompue d'événements
 * au même emplacement. « lecteur non affecté » (station_id NULL) compte comme un emplacement à
 * part entière : d'où les comparaisons « IS NOT », vraies aussi entre NULL et un poste.
 * Calcul en deux temps, par lectures d'index :
 *   1. b.k : clé du dernier événement AILLEURS qu'à l'emplacement actuel (le départ de
 *      l'emplacement précédent), ou '' s'il n'y en a aucun. On remonte les scans de la puce
 *      (index scans_by_uid, migration 006) jusqu'au premier scan d'un autre emplacement, on lit
 *      de même la dernière correction vers un autre poste (index corrections_by_item), et on
 *      garde la plus récente des deux clés.
 *   2. arrived_at : heure du premier événement APRÈS b.k (tous à l'emplacement actuel, par
 *      construction) : une lecture d'index à partir de l'heure de b.k, pour les scans et pour
 *      les corrections ; la plus ancienne des deux.
 * Exemple : scans B (lundi), A (mardi), B (mercredi 9 h), B (mercredi 14 h) → b.k = le scan A
 * de mardi, arrived_at = mercredi 9 h.
 *
 * Valeurs sentinelles, car max() et min() à plusieurs arguments rendent NULL dès qu'un argument
 * est NULL : '' (avant toute clé) quand il n'y a pas d'événement ailleurs, '~' (après toute
 * heure, qui commence par un chiffre) quand il n'y a pas de scan ou pas de correction après
 * b.k. Au moins l'un des deux existe : le dernier événement est forcément après b.k.
 *
 * Choix de forme, mesurés (5 000 objets, 300 000 scans ; rapport de l'étape U0) :
 *   - la vue est la table de départ (FROM item_locations), et tout le calcul est fait dans la
 *     même ligne : les scans de la puce viennent d'être lus par la vue et sont encore en
 *     mémoire. (Avec FROM items LEFT JOIN, SQLite calcule d'abord la vue pour tous les objets,
 *     puis l'heure d'arrivée : environ 40 % plus lent.) MATERIALIZED garde cet ordre de calcul ;
 *     l'appelant rattache ensuite les objets jamais localisés par LEFT JOIN ;
 *   - b est une sous-requête avec LIMIT : SQLite la calcule une fois, puis b.k est relu quatre
 *     fois (sans LIMIT, il pourrait recopier son calcul à chaque usage).
 * Coût par objet : la dernière série de scans au même endroit est parcourue (en général
 * quelques scans : on scanne en arrivant au poste), plus quelques lectures d'index.
 *
 * BORNE (MAX_RUN_SCANS) : la remontée examine au plus les MAX_RUN_SCANS scans les plus
 * récents de la puce. Sans borne, son coût croît sans limite avec la série : une puce posée en
 * permanence sur un lecteur, ou un lecteur compromis qui répète un même UID, ralentirait à
 * chaque affichage la liste, la fiche et le poste, et avec elles tout le serveur (node:sqlite
 * est synchrone, la réception des trames attend aussi). Si aucun des scans examinés n'est
 * ailleurs et qu'il en existe au moins MAX_RUN_SCANS, la limite d'examen tient lieu de départ :
 * arrived_at = heure du plus ancien scan examiné, arrived_at_bounded = 1 (« depuis au moins »).
 * Une correction vers un autre poste plus récente que ce scan redonne un résultat exact.
 * (Une puce qui a exactement MAX_RUN_SCANS scans, tous au même endroit, est aussi marquée :
 * « au moins » reste vrai, et cela évite une lecture de plus.)
 *
 * Mise en forme : le calcul par objet rend une seule valeur texte, « heure|source|borne »
 * (packed), découpée ensuite dans la table locations. Une sous-requête ne rend qu'une valeur ;
 * la découper dans une table matérialisée évite de refaire le calcul pour chaque colonne.
 *
 * @param {string} filter condition SQL CONSTANTE sur l (item_locations) et i (items), écrite
 *   dans le code, jamais construite à partir d'une saisie (paramètres liés par « ? »).
 */
export function withLocations(filter) {
  // Lecture de bas en haut :
  //   x.ek : clé du dernier scan AILLEURS parmi les MAX_RUN_SCANS scans les plus récents de la
  //          puce (w, lus à rebours dans l'index ; la lecture s'arrête au premier trouvé) ;
  //   y.bt : seulement si x.ek est NULL, heure du MAX_RUN_SCANS-ième scan le plus récent
  //          (NULL s'il y en a moins : la série couvre alors tout l'historique, résultat exact) ;
  //   y.ck : clé de la dernière correction vers un autre poste ;
  //   b.k  : la plus récente des clés (x.ek, ou « bt| » qui précède tout événement de l'heure
  //          bt, et y.ck) ; b.bounded : la borne d'examen a servi de départ ;
  //   nxt  : premier scan et première correction après b.k (sentinelle '~' si aucun) ;
  //   packed : « heure d'arrivée|source de l'arrivée|borne ». À heure égale, le scan précède
  //          la correction (ordre de la vue) : l'arrivée est une correction seulement si fc < fs.
  return `WITH located AS MATERIALIZED (
  SELECT l.item_id, l.station_id, l.at, l.source, l.reader_id,
         (SELECT CASE WHEN nxt.fc < nxt.fs THEN nxt.fc || '|manual|' ELSE nxt.fs || '|scan|' END || nxt.bounded
            FROM (SELECT coalesce((SELECT s.received_at
                                     FROM scans s
                                    WHERE s.uid_nfc = i.uid_nfc
                                      AND s.received_at >= substr(b.k, 1, instr(b.k, '|') - 1)
                                      AND s.received_at || '|0|' || printf('%019d', s.id) > b.k
                                    ORDER BY s.received_at, s.id
                                    LIMIT 1), '~') AS fs,
                         coalesce((SELECT c.created_at
                                     FROM location_corrections c
                                    WHERE c.item_id = i.id
                                      AND c.created_at >= substr(b.k, 1, instr(b.k, '|') - 1)
                                      AND c.created_at || '|1|' || printf('%019d', c.id) > b.k
                                    ORDER BY c.created_at, c.id
                                    LIMIT 1), '~') AS fc,
                         b.bounded
                    FROM (SELECT max(coalesce(y.ek, y.bt || '|', ''), coalesce(y.ck, '')) AS k,
                                 CASE WHEN y.ek IS NULL AND y.bt IS NOT NULL AND coalesce(y.ck, '') < y.bt || '|'
                                      THEN 1 ELSE 0 END AS bounded
                            FROM (SELECT x.ek,
                                         CASE WHEN x.ek IS NULL THEN
                                           (SELECT s.received_at
                                              FROM scans s
                                             WHERE s.uid_nfc = i.uid_nfc
                                             ORDER BY s.received_at DESC, s.id DESC
                                             LIMIT 1 OFFSET ${MAX_RUN_SCANS - 1})
                                         END AS bt,
                                         (SELECT c.created_at || '|1|' || printf('%019d', c.id)
                                            FROM location_corrections c
                                           WHERE c.item_id = i.id AND c.station_id IS NOT l.station_id
                                           ORDER BY c.created_at DESC, c.id DESC
                                           LIMIT 1) AS ck
                                    FROM (SELECT (SELECT w.received_at || '|0|' || printf('%019d', w.id)
                                                    FROM (SELECT s.received_at, s.id, s.station_id
                                                            FROM scans s
                                                           WHERE s.uid_nfc = i.uid_nfc
                                                           ORDER BY s.received_at DESC, s.id DESC
                                                           LIMIT ${MAX_RUN_SCANS}) AS w
                                                   WHERE w.station_id IS NOT l.station_id
                                                   ORDER BY w.received_at DESC, w.id DESC
                                                   LIMIT 1) AS ek
                                          LIMIT 1) AS x
                                   LIMIT 1) AS y
                           LIMIT 1) AS b
                   LIMIT 1) AS nxt
         ) AS packed
    FROM item_locations l
    JOIN items i ON i.id = l.item_id
   WHERE ${filter}
),
locations AS (
  SELECT item_id, station_id, at, source, reader_id,
         substr(packed, 1, instr(packed, '|') - 1)                     AS arrived_at,
         CASE WHEN instr(packed, '|manual|') > 0 THEN 'manual' ELSE 'scan' END AS arrival_source,
         CAST(substr(packed, -1) AS INTEGER)                           AS arrived_at_bounded
    FROM located
)
`;
}

// Colonnes de localisation (table « locations » de withLocations, D-006). at NULL = jamais
// localisé ; at = heure du DERNIER événement (scan ou correction) ; arrived_at = heure
// d'arrivée à cet emplacement (affichée « Depuis »), arrived_at_bounded = 1 pour « depuis au
// moins », arrival_source = nature de l'événement d'arrivée ; station_id NULL avec at
// renseigné = scan sur un lecteur non affecté ; source = nature du DERNIER événement, 'scan'
// (reader_id renseigné) ou 'manual' (correction manuelle, migration 004).
const LOCATION_COLUMNS = 'l.at, l.arrived_at, l.arrived_at_bounded, l.arrival_source, l.source, l.reader_id, l.station_id, st.name AS station_name';
const NO_LOCATION = {
  at: null, arrived_at: null, arrived_at_bounded: null, arrival_source: null, source: null, reader_id: null, station_id: null, station_name: null,
};

// ---------------------------------------------------------------- recherche (étape U2)
//
// Règle : la saisie est découpée en mots. Un objet correspond si CHAQUE mot se retrouve (casse
// et accents ignorés, fold) dans son nom, OU dans la valeur d'une de ses propriétés libres, OU
// (mot hexadécimal, règle uidFragment) dans le numéro de sa puce. La saisie ENTIÈRE reste aussi
// cherchée comme numéro de puce, comme avant U2 : « 04 a1 b2 » (numéro recopié groupé par 2,
// comme à l'écran) trouve la puce 04A1B2..., alors qu'aucun de ses mots n'a 4 caractères.
// Les clés des propriétés ne sont pas cherchées (« Marque » trouverait toutes les fiches qui ont
// une marque) ; seules leurs valeurs le sont.
//
// Classement (RANK_*, détail ci-dessous) : mots entiers du nom, puis débuts de mots, puis
// morceaux de mots (à chaque fois, nom commençant par le premier mot d'abord), puis le reste (un mot trouvé dans une
// propriété ou dans la puce) ; à rang égal, ordre alphabétique (collator), puis numéro de fiche.
//
// SÉCURITÉ et coût : la comparaison est faite en JS sur les lignes lues (id, nom, puce,
// propriétés), sans aucun motif LIKE construit à partir de la saisie (ni joker à échapper, ni
// motif tronqué au caractère NUL). node:sqlite est synchrone : la recherche bloque le serveur le
// temps de son calcul. Elle est donc faite AVANT le calcul des emplacements, qui n'est fait que
// pour les fiches retenues (et, pour la palette, seulement pour les MAX_SEARCH_RESULTS premières).
// Mesure (test/recherche-charge.test.js) : voir le rapport de l'étape U2 et ce test.

// Nombre de résultats renvoyés à la palette de recherche (GET /api/recherche).
export const MAX_SEARCH_RESULTS = 8;
// Rangs, du meilleur au moins bon (tous les mots dans le nom, sauf RANK_OTHER) :
const RANK_WORDS_PREFIX = 0; // mots entiers, et le nom commence par le premier mot
const RANK_WORDS = 1; //        mots entiers
const RANK_STARTS_PREFIX = 2; // débuts de mots, et le nom commence par le premier mot
const RANK_STARTS = 3; //       débuts de mots (« 87 » dans « 870 »)
const RANK_PARTS = 4; //        morceaux de mots (« ultim » dans « multimètre »)
const RANK_OTHER = 5; //        au moins un mot trouvé dans une propriété ou dans la puce
// Séparateurs de mots d'un nom : tout ce qui n'est ni lettre ni chiffre (« n° 7 » donne « n »
// et « 7 »). Un mot est aussi coupé entre lettres et chiffres (« 87V » donne « 87v », « 87 » et
// « v ») : « fluke 87 » trouve alors « 87 » en mot entier dans « Fluke 87V », et seulement en
// début de mot dans « Fluke 870 ».
const NAME_WORD_SEPARATORS = /[^\p{L}\p{N}]+/u;
const LETTER_DIGIT_BOUNDARY = /(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u;

/** Mots d'un nom en forme de comparaison, coupés aussi entre lettres et chiffres. */
function nameWords(foldedName) {
  const words = new Set();
  for (const word of foldedName.split(NAME_WORD_SEPARATORS)) {
    if (word === '') continue;
    words.add(word);
    for (const part of word.split(LETTER_DIGIT_BOUNDARY)) words.add(part);
  }
  return words;
}

/**
 * Saisie (déjà passée par normalizeQuery) → mots en forme de comparaison, et fragment d'UID de la
 * saisie entière (ou null). Saisie vide : aucun mot.
 */
export function searchTerms(query) {
  return { words: fold(query).split(' ').filter((word) => word !== ''), wholeUid: uidFragment(query) };
}

/**
 * Une ligne {name, uid_nfc, properties (texte JSON)} correspond-elle aux mots ? null si non ;
 * sinon {rank, found}, où found dit où la saisie a été trouvée, pour l'affichage :
 *   {type: 'nom'} ; {type: 'propriete', key, value} (première propriété qui a servi) ;
 *   {type: 'puce'} (au moins un mot, ou la saisie entière, trouvé dans le numéro de puce).
 * Les propriétés ne sont lues (JSON.parse) que si un mot manque dans le nom.
 */
export function matchItem(row, { words, wholeUid }) {
  const name = fold(row.name);
  let values = null; // [clé, valeur, valeur en forme de comparaison], lues à la demande
  let property = null;
  let chip = false;
  let allWords = words.length > 0;
  for (const word of words) {
    if (name.includes(word)) continue;
    values ??= propertyPairs(row.properties).map(([key, value]) => [key, value, fold(value)]);
    const hit = values.find(([, , folded]) => folded.includes(word));
    if (hit) {
      property ??= hit;
      continue;
    }
    const fragment = uidFragment(word);
    if (fragment !== null && row.uid_nfc !== null && row.uid_nfc.includes(fragment)) {
      chip = true;
      continue;
    }
    allWords = false;
    break;
  }
  if (!allWords) {
    if (wholeUid !== null && row.uid_nfc !== null && row.uid_nfc.includes(wholeUid)) return { rank: RANK_OTHER, found: { type: 'puce' } };
    return null;
  }
  if (chip) return { rank: RANK_OTHER, found: { type: 'puce' } };
  if (property) return { rank: RANK_OTHER, found: { type: 'propriete', key: property[0], value: property[1] } };
  const tokens = nameWords(name);
  const prefix = name.startsWith(words[0]);
  let rank = RANK_PARTS;
  if (words.every((word) => tokens.has(word))) rank = prefix ? RANK_WORDS_PREFIX : RANK_WORDS;
  else if (words.every((word) => [...tokens].some((token) => token.startsWith(word)))) rank = prefix ? RANK_STARTS_PREFIX : RANK_STARTS;
  return { rank, found: { type: 'nom' } };
}

/**
 * Fiches qui correspondent à la saisie (non vide), classées : [{id, name, rank, found}].
 * Une seule requête, sans emplacement (calculé ensuite, pour les fiches retenues seulement).
 */
function rankedMatches(db, query) {
  const terms = searchTerms(query);
  const matches = [];
  for (const row of db.prepare('SELECT id, name, uid_nfc, properties FROM items').all()) {
    const match = matchItem(row, terms);
    if (match) matches.push({ id: row.id, name: row.name, ...match });
  }
  return matches.sort((a, b) => a.rank - b.rank || collator.compare(a.name, b.name) || a.id - b.id);
}

/**
 * Lignes de liste (id, name, uid_nfc et colonnes de localisation) des fiches dont les numéros
 * sont donnés, dans l'ordre donné. Le filtre de withLocations est une condition CONSTANTE : la
 * liste des numéros est liée en paramètre, sous forme de tableau JSON lu par json_each (aucune
 * concaténation dans le SQL). Une fiche supprimée entre-temps (autre processus) est omise.
 */
function listRowsFor(db, ids) {
  if (ids.length === 0) return [];
  const json = JSON.stringify(ids);
  const rows = db.prepare(
    `${withLocations('l.item_id IN (SELECT value FROM json_each(?))')}
     SELECT i.id, i.name, i.uid_nfc, i.properties, ${LOCATION_COLUMNS}
       FROM items i
       LEFT JOIN locations l ON l.item_id = i.id
       LEFT JOIN stations st ON st.id = l.station_id
      WHERE i.id IN (SELECT value FROM json_each(?))`
  ).all(json, json).map(withType);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id)).filter((row) => row !== undefined);
}

/**
 * Inventaire : saisie vide, tout l'inventaire trié par nom ; sinon les fiches qui correspondent
 * à la saisie (règle et classement ci-dessus).
 *
 * Saisie vide : une seule requête, sans requête par ligne ; la localisation y est calculée une
 * fois pour tous les objets, par lectures d'index (migration 003, withLocations).
 */
export function listItems(db, query) {
  if (query !== '') return listRowsFor(db, rankedMatches(db, query).map((match) => match.id));
  const rows = db.prepare(
    `${withLocations('1')}
     SELECT i.id, i.name, i.uid_nfc, i.properties, ${LOCATION_COLUMNS}
       FROM items i
       LEFT JOIN locations l ON l.item_id = i.id
       LEFT JOIN stations st ON st.id = l.station_id`
  ).all().map(withType);
  return rows.sort((a, b) => collator.compare(a.name, b.name) || a.id - b.id);
}

// ---------------------------------------------------------------- type d'objet
//
// Pas de colonne dédiée (aucun changement de schéma) : le type d'un objet est la valeur de sa
// propriété libre « Type » (ou, à défaut, « Catégorie »), clé comparée sans casse ni accents
// (fold). Valeur vide ou faite de blancs : pas de type.
export const TYPE_KEY = 'Type';
const TYPE_KEYS = ['type', 'categorie'];

/** Propriétés stockées (texte JSON) → type (texte) ou null. */
export function itemType(propertiesJson) {
  const pairs = propertyPairs(propertiesJson);
  for (const wanted of TYPE_KEYS) {
    const pair = pairs.find(([key]) => fold(key).trim() === wanted);
    if (pair && pair[1].trim() !== '') return pair[1].trim();
  }
  return null;
}

/** Ligne SQL avec properties → ligne de liste avec type, sans les propriétés (inutiles ensuite). */
function withType(row) {
  const { properties, ...rest } = row;
  return { ...rest, type: itemType(properties) };
}

/**
 * Types existants dans tout l'inventaire, triés A→Z (collator), sans doublon à la casse et aux
 * accents près (la première graphie rencontrée, par numéro de fiche, est gardée).
 */
export function listTypes(db) {
  const seen = new Map();
  for (const { properties } of db.prepare('SELECT properties FROM items ORDER BY id').all()) {
    const type = itemType(properties);
    if (type !== null && !seen.has(fold(type))) seen.set(fold(type), type);
  }
  return [...seen.values()].sort((a, b) => collator.compare(a, b));
}

// ---------------------------------------------------------------- tri de la liste
//
// Paramètres d'URL de la page Inventaire : ?tri=objet|emplacement|depuis&ordre=asc|desc.
// Ordre « naturel » d'une colonne (premier clic) : objet et emplacement de A à Z, depuis : le plus
// récent d'abord. Les valeurs reçues ne sont comparées qu'à ces listes fixes : aucune n'entre
// dans le SQL ni dans le HTML telle quelle. Valeur inconnue : ignorée (tri par défaut).
export const SORT_NATURAL_ORDER = Object.freeze({ objet: 'asc', type: 'asc', emplacement: 'asc', depuis: 'desc' });

/**
 * Paramètres ?tri= et ?ordre= → {key, order}, ou null (pas de tri choisi, ou colonne inconnue).
 * Colonne connue mais ordre absent ou inconnu : ordre naturel de la colonne.
 */
export function parseSort(key, order) {
  if (typeof key !== 'string' || !Object.hasOwn(SORT_NATURAL_ORDER, key)) return null;
  return { key, order: order === 'asc' || order === 'desc' ? order : SORT_NATURAL_ORDER[key] };
}

/**
 * Groupe d'une ligne pour le tri par emplacement : 0 poste nommé, 1 lecteur non affecté, 2 poste
 * supprimé (station_id renseigné, nom introuvable), 3 jamais localisé. Les groupes 1 à 3 restent
 * après les postes nommés, dans cet ordre, que le tri soit croissant ou décroissant.
 */
function placeGroup(row) {
  if (row.at === null) return 3;
  if (row.station_id === null) return 1;
  return row.station_name === null || row.station_name === undefined ? 2 : 0;
}

/**
 * Lignes de liste (listItems) → nouvelle liste triée selon sort ({key, order}, parseSort).
 * - type : propriété « Type » (itemType), A→Z ou Z→A, fiches sans type en fin ;
 * - objet : nom (collator : casse et accents ignorés, « Poste 2 » avant « Poste 10 ») ;
 * - emplacement : postes nommés A→Z (ou Z→A), puis « lecteur non affecté », « poste supprimé »
 *   et « jamais localisé », toujours en fin et dans cet ordre (placeGroup) ;
 * - depuis : heure d'arrivée (arrived_at, ou at à défaut, comme l'affichage) ; heures ISO 8601
 *   UTC au même format, donc l'ordre alphabétique est l'ordre chronologique. Les jamais
 *   localisés restent en fin dans les deux ordres ;
 * - égalités départagées par le nom (A à Z, quel que soit l'ordre), puis par le numéro de fiche.
 */
export function sortItems(rows, { key, order }) {
  const sign = order === 'desc' ? -1 : 1;
  const byName = (a, b) => collator.compare(a.name, b.name) || a.id - b.id;
  let compare;
  if (key === 'objet') compare = (a, b) => sign * byName(a, b);
  else if (key === 'type') {
    // Fiches sans type toujours en fin ; égalités par nom.
    compare = (a, b) => {
      if (a.type === null || b.type === null) return a.type === b.type ? byName(a, b) : a.type === null ? 1 : -1;
      return sign * collator.compare(a.type, b.type) || byName(a, b);
    };
  } else if (key === 'emplacement') {
    compare = (a, b) => {
      const groupA = placeGroup(a);
      const groupB = placeGroup(b);
      if (groupA !== groupB) return groupA - groupB;
      return (groupA === 0 ? sign * collator.compare(a.station_name, b.station_name) : 0) || byName(a, b);
    };
  } else {
    compare = (a, b) => {
      const lostA = a.at === null;
      const lostB = b.at === null;
      if (lostA || lostB) return lostA === lostB ? byName(a, b) : lostA ? 1 : -1;
      const x = a.arrived_at ?? a.at;
      const y = b.arrived_at ?? b.at;
      return sign * (x < y ? -1 : x > y ? 1 : 0) || byName(a, b);
    };
  }
  return [...rows].sort(compare);
}

// ---------------------------------------------------------------- filtres de la liste
//
// Paramètres d'URL de la page Inventaire, combinables entre eux, avec la recherche et le tri :
//   ?poste=<numéro de poste existant>|non-affecte|jamais   ?arrivee=aujourdhui|7j|plus-7j|plus-30j
//   ?puce=avec|sans   ?type=<type existant>|-  (« - » : sans type)
// « arrivee » porte sur l'heure d'arrivée à l'emplacement actuel (D-016, colonne « Depuis ») ;
// les objets jamais localisés n'ont pas d'arrivée et sont exclus par ces filtres.
// Valeurs comparées à des listes fixes (ou aux postes existants) : valeur inconnue ignorée.
export const ARRIVAL_FILTERS = Object.freeze(['aujourdhui', '7j', 'plus-7j', 'plus-30j']);
export const CHIP_FILTERS = Object.freeze(['avec', 'sans']);
export const NO_TYPE = '-'; // valeur du filtre « Sans type »
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Paramètres reçus (textes ou null) → {station, arrival, chip}, chacun null si absent ou
 * inconnu. station : numéro (Number) d'un poste de stationIds, 'non-affecte' (vu en dernier par
 * un lecteur rattaché à aucun poste) ou 'jamais'.
 */
export function parseFilters({ poste, arrivee, puce, type = null }, stationIds, types = []) {
  let station = null;
  if (poste === 'jamais' || poste === 'non-affecte') station = poste;
  else if (typeof poste === 'string' && /^[1-9][0-9]{0,15}$/.test(poste) && stationIds.includes(Number(poste))) station = Number(poste);
  return {
    station,
    arrival: ARRIVAL_FILTERS.includes(arrivee) ? arrivee : null,
    chip: CHIP_FILTERS.includes(puce) ? puce : null,
    // Type : « - » (sans type) ou un type existant (graphie de listTypes), sinon ignoré.
    type: type === NO_TYPE ? NO_TYPE : (typeof type === 'string' ? types.find((t) => fold(t) === fold(type)) ?? null : null),
  };
}

/** Au moins un filtre actif ? */
export function hasFilters(filters) {
  return filters.station !== null || filters.arrival !== null || filters.chip !== null || (filters.type ?? null) !== null;
}

/**
 * Lignes de liste (listItems) → celles qui passent tous les filtres, dans le même ordre.
 * now : instant de référence (ms) ; « aujourd'hui » : même jour calendaire que now, dans le
 * fuseau du serveur (comme l'affichage des dates) ; 7 et 30 jours : durées glissantes.
 */
export function filterItems(rows, filters, now, timeZone = undefined) {
  if (!hasFilters(filters)) return rows;
  return rows.filter((row) => {
    if (filters.station === 'jamais' && row.at !== null) return false;
    if (filters.station === 'non-affecte' && (row.at === null || row.station_id !== null)) return false;
    if (typeof filters.station === 'number' && (row.at === null || row.station_id !== filters.station)) return false;
    if (filters.chip === 'avec' && row.uid_nfc === null) return false;
    if (filters.chip === 'sans' && row.uid_nfc !== null) return false;
    if (filters.type === NO_TYPE && row.type !== null) return false;
    if (typeof filters.type === 'string' && filters.type !== NO_TYPE && (row.type === null || fold(row.type) !== fold(filters.type))) return false;
    if (filters.arrival !== null) {
      if (row.at === null) return false;
      const iso = row.arrived_at ?? row.at;
      const elapsed = now - Date.parse(iso);
      if (filters.arrival === 'aujourdhui' && !isSameDay(iso, now, timeZone)) return false;
      if (filters.arrival === '7j' && !(elapsed <= 7 * DAY_MS)) return false;
      if (filters.arrival === 'plus-7j' && !(elapsed > 7 * DAY_MS)) return false;
      if (filters.arrival === 'plus-30j' && !(elapsed > 30 * DAY_MS)) return false;
    }
    return true;
  });
}

/**
 * Paramètres d'adresse de la page Inventaire (liens de tri, « Effacer », formulaire), dans un
 * ordre fixe : q, filtres, tri. Les parties à omettre sont passées à null.
 */
export function inventoryParams({ query = '', filters = null, sort = null } = {}) {
  const params = new URLSearchParams();
  if (query !== '') params.set('q', query);
  if (filters !== null) {
    if (filters.station !== null) params.set('poste', String(filters.station));
    if (filters.arrival !== null) params.set('arrivee', filters.arrival);
    if (filters.chip !== null) params.set('puce', filters.chip);
    if ((filters.type ?? null) !== null) params.set('type', filters.type);
  }
  if (sort !== null) {
    params.set('tri', sort.key);
    params.set('ordre', sort.order);
  }
  return params;
}

/**
 * Recherche pour la palette (GET /api/recherche) : {total, items}, où items sont les `limit`
 * premières fiches (lignes de liste, plus found : où la saisie a été trouvée). Saisie vide :
 * aucun résultat. L'emplacement n'est calculé que pour ces `limit` fiches.
 */
export function searchItems(db, query, limit = MAX_SEARCH_RESULTS) {
  if (query === '') return { total: 0, items: [] };
  const matches = rankedMatches(db, query);
  const shown = matches.slice(0, limit);
  const found = new Map(shown.map((match) => [match.id, match.found]));
  const items = listRowsFor(db, shown.map((match) => match.id)).map((row) => ({ ...row, found: found.get(row.id) }));
  return { total: matches.length, items };
}

/**
 * Fiche complète avec sa localisation, ou null si elle n'existe pas.
 * properties : liste de paires [clé, valeur texte], dans l'ordre d'Object.entries : clés
 * entières (« 1 », « 42 ») d'abord, par ordre croissant, puis les autres dans l'ordre stocké.
 */
export function getItem(db, id) {
  const row = db.prepare(
    'SELECT id, uid_nfc, name, properties, notes, created_at, updated_at FROM items WHERE id = ?'
  ).get(id);
  if (!row) return null;
  // Localisation lue à part, filtrée par item_id DANS la clause WITH : seul cet objet est
  // calculé (la table matérialisée n'a qu'une ligne).
  const location = db.prepare(
    `${withLocations('l.item_id = ?')}
     SELECT ${LOCATION_COLUMNS}
       FROM locations l
       LEFT JOIN stations st ON st.id = l.station_id`
  ).get(id) ?? NO_LOCATION;
  // Localisation issue d'une correction manuelle : son auteur. C'est la dernière correction de
  // l'objet, avec le même ordre que la vue (heure, puis id) ; index corrections_by_item.
  const correctedBy = location.source !== 'manual' ? null : db.prepare(
    `SELECT u.username
       FROM location_corrections c JOIN users u ON u.id = c.user_id
      WHERE c.item_id = ?
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 1`
  ).get(id)?.username ?? null;
  return { ...row, ...location, corrected_by: correctedBy, properties: propertyPairs(row.properties) };
}

/**
 * Propriétés stockées (texte JSON d'un objet, garanti par le CHECK de la table) → liste de
 * paires [clé, valeur texte]. Valeur non textuelle (donnée importée) : affichée en JSON.
 */
export function propertyPairs(json) {
  return Object.entries(JSON.parse(json))
    .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)]);
}
