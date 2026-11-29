// Génération des certificats TLS de l'application, en JavaScript pur (étape U8, D-027).
//
// Pourquoi : un PC client n'a pas OpenSSL en ligne de commande. node:crypto sait générer des clés
// et signer, mais pas fabriquer un certificat X.509 : on écrit donc ici l'encodage DER, à la main,
// limité au strict nécessaire (RFC 5280). Mêmes paramètres que tools/devcert.sh :
//   - une autorité racine (CA) auto-signée, ECDSA P-256 / SHA-256 :
//       basicConstraints critique CA:TRUE, pathlen:0 ;
//       keyUsage critique keyCertSign + cRLSign ;
//       nameConstraints CRITIQUE : seuls DNS:localhost, IP:127.0.0.1/32 et IP:::1/128 sont permis ;
//   - un certificat serveur signé par elle :
//       SAN DNS:localhost, IP:127.0.0.1, IP:::1 ; extendedKeyUsage serverAuth ;
//       basicConstraints critique CA:FALSE ; keyUsage critique digitalSignature ; ~825 jours.
//
// SÉCURITÉ (à l'attention de l'auditeur) :
//   - la contrainte de noms rend la CA inoffensive si sa clé fuit : un client qui lui ferait
//     confiance refuserait tout certificat émis pour un autre nom que localhost / la boucle locale ;
//   - aucune CA n'est ajoutée au magasin de Windows : la fenêtre de l'application fait confiance à
//     l'empreinte de la clé du serveur (tools/lanceur.mjs, D-018) ;
//   - clés générées par le CSPRNG du système (generateKeyPairSync), numéros de série aléatoires
//     (128 bits), clés privées exportées en PKCS#8 et écrites par l'appelant avec des droits
//     restreints (server/application.js).

import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, randomBytes, createHash, X509Certificate } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
export const CA_DAYS = 3650;
export const SERVER_DAYS = 825;

// ---------------------------------------------------------------------------------------------
// Encodeur DER minimal. Chaque élément est un Buffer « TLV » : étiquette, longueur, contenu.
// ---------------------------------------------------------------------------------------------

/** Longueur DER : forme courte (< 128) ou longue (0x80 | nombre d'octets, puis la valeur). */
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** Élément DER : étiquette (un octet) + longueur + contenu. */
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

const sequence = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const octetString = (buf) => tlv(0x04, buf);
const utf8String = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const booleanTrue = () => tlv(0x01, Buffer.from([0xff]));
/** Étiquette de contexte [n] explicite (construite) : enveloppe un élément complet. */
const explicit = (n, item) => tlv(0xa0 | n, item);
/** Étiquette de contexte [n] implicite, primitive : remplace l'étiquette d'origine. */
const implicitPrimitive = (n, content) => tlv(0x80 | n, content);
/** Étiquette de contexte [n] implicite, construite (ex. une SEQUENCE OF). */
const implicitConstructed = (n, content) => tlv(0xa0 | n, content);

/** INTEGER positif à partir d'octets non signés (gros-boutiste) : zéros de tête retirés, 0x00 ajouté si le bit de poids fort est à 1. */
function unsignedInteger(bytes) {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  let content = bytes.subarray(i);
  if (content[0] & 0x80) content = Buffer.concat([Buffer.from([0]), content]);
  return tlv(0x02, content);
}
const smallInteger = (n) => unsignedInteger(Buffer.from([n]));

/** OBJECT IDENTIFIER : deux premiers arcs fusionnés (40·a + b), puis base 128. */
function oid(dotted) {
  const arcs = dotted.split('.').map(Number);
  const values = [40 * arcs[0] + arcs[1], ...arcs.slice(2)];
  const bytes = [];
  for (const value of values) {
    const chunk = [value & 0x7f];
    for (let v = Math.floor(value / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** BIT STRING : premier octet = nombre de bits inutilisés à la fin. */
const bitString = (bytes, unusedBits = 0) => tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));

/**
 * Date X.509 : UTCTime (AAMMJJhhmmssZ) jusqu'en 2049, GeneralizedTime (AAAAMMJJhhmmssZ) ensuite
 * (RFC 5280 §4.1.2.5). Secondes entières, toujours en UTC.
 */
function time(date) {
  const iso = date.toISOString(); // AAAA-MM-JJThh:mm:ss.sssZ
  const digits = iso.slice(0, 19).replace(/[-:T]/g, ''); // AAAAMMJJhhmmss
  const year = date.getUTCFullYear();
  return year < 2050 ? tlv(0x17, Buffer.from(`${digits.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${digits}Z`));
}

// ---------------------------------------------------------------------------------------------
// Briques X.509
// ---------------------------------------------------------------------------------------------

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  nameConstraints: '2.5.29.30',
  authorityKeyIdentifier: '2.5.29.35',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

// Algorithme de signature ECDSA/SHA-256 : sans paramètres (RFC 5758 §3.2).
const SIGNATURE_ALGORITHM = sequence(oid(OID.ecdsaWithSha256));

/** Nom distinctif réduit à un CN (UTF8String). */
const name = (commonName) => sequence(set(sequence(oid(OID.commonName), utf8String(commonName))));

/** Extension : OID, indicateur critique (omis s'il est faux : valeur par défaut en DER), valeur DER. */
function extension(id, critical, valueDer) {
  return critical
    ? sequence(oid(id), booleanTrue(), octetString(valueDer))
    : sequence(oid(id), octetString(valueDer));
}

// Noms généraux (GeneralName) : dNSName [2] IA5String, iPAddress [7] OCTET STRING.
const dnsName = (host) => implicitPrimitive(2, Buffer.from(host, 'ascii'));
const ipAddress = (bytes) => implicitPrimitive(7, bytes);

const IPV4_LOOPBACK = Buffer.from([127, 0, 0, 1]);
const IPV6_LOOPBACK = Buffer.from([...Array(15).fill(0), 1]);

/** Les noms du serveur : localhost, 127.0.0.1 et ::1, rien d'autre. */
const SERVER_NAMES = [dnsName('localhost'), ipAddress(IPV4_LOOPBACK), ipAddress(IPV6_LOOPBACK)];

/**
 * nameConstraints (RFC 5280 §4.2.1.10) : permittedSubtrees [0] = SEQUENCE OF GeneralSubtree,
 * chaque sous-arbre ne contenant que sa base (minimum 0 par défaut, pas de maximum). Pour une
 * adresse IP, la base est l'adresse suivie de son masque : /32 en IPv4, /128 en IPv6.
 */
function nameConstraintsValue() {
  return sequence(implicitConstructed(0, Buffer.concat([
    sequence(dnsName('localhost')),
    sequence(ipAddress(Buffer.concat([IPV4_LOOPBACK, Buffer.alloc(4, 0xff)]))),
    sequence(ipAddress(Buffer.concat([IPV6_LOOPBACK, Buffer.alloc(16, 0xff)]))),
  ])));
}

/**
 * Identifiant de clé (RFC 5280 §4.2.1.2, méthode 1) : SHA-1 de la clé publique brute (le point
 * EC non compressé, contenu du BIT STRING de la SubjectPublicKeyInfo). Ce n'est qu'un repère pour
 * chaîner les certificats, pas un contrôle de sécurité.
 */
function keyIdentifier(publicKey) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  return createHash('sha1').update(point).digest();
}

/** Numéro de série : 16 octets aléatoires, positif et non nul (RFC 5280 §4.1.2.2). */
function serialNumber() {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x7f) | 0x01;
  return unsignedInteger(bytes);
}

/**
 * Certificat X.509 v3 signé, en PEM.
 * @param {object} p
 * @param {string} p.subject   CN du sujet
 * @param {string} p.issuer    CN de l'émetteur (identique au sujet pour la CA)
 * @param {KeyObject} p.publicKey   clé publique certifiée
 * @param {KeyObject} p.signingKey  clé privée de l'émetteur
 * @param {Date} p.notBefore
 * @param {Date} p.notAfter
 * @param {Buffer[]} p.extensions   extensions déjà encodées
 */
function certificate({ subject, issuer, publicKey, signingKey, notBefore, notAfter, extensions }) {
  const tbs = sequence(
    explicit(0, smallInteger(2)), // version v3
    serialNumber(),
    SIGNATURE_ALGORITHM,
    name(issuer),
    sequence(time(notBefore), time(notAfter)),
    name(subject),
    publicKey.export({ type: 'spki', format: 'der' }), // SubjectPublicKeyInfo, déjà en DER
    explicit(3, sequence(...extensions)),
  );
  // Signature ECDSA au format DER (SEQUENCE de deux INTEGER), celui qu'attend X.509.
  const signature = sign('sha256', tbs, { key: signingKey, dsaEncoding: 'der' });
  const der = sequence(tbs, SIGNATURE_ALGORITHM, bitString(signature));
  const base64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`;
}

const newKeyPair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pkcs8 = (privateKey) => privateKey.export({ type: 'pkcs8', format: 'pem' });

// Petite marge dans le passé : une horloge légèrement en retard ne rend pas le certificat « pas
// encore valide ».
const BACKDATE_MS = 5 * 60 * 1000;

/**
 * Nouvelle autorité racine, limitée à la boucle locale.
 * @returns {{ cert: string, key: string }} PEM (clé en PKCS#8)
 */
export function generateCa({ now = new Date(), days = CA_DAYS, commonName = 'MetroTrack CA locale' } = {}) {
  const { publicKey, privateKey } = newKeyPair();
  const notBefore = new Date(now.getTime() - BACKDATE_MS);
  const cert = certificate({
    subject: commonName,
    issuer: commonName,
    publicKey,
    signingKey: privateKey,
    notBefore,
    notAfter: new Date(now.getTime() + days * DAY_MS),
    extensions: [
      // CA:TRUE, pathlen:0 : elle ne signe que des certificats finaux, pas d'autre autorité.
      extension(OID.basicConstraints, true, sequence(booleanTrue(), smallInteger(0))),
      // keyCertSign (bit 5) + cRLSign (bit 6) = 0b0000_0110 ; dernier bit utile = 6, donc 1 bit
      // inutilisé (DER : les bits nuls de fin sont retirés).
      extension(OID.keyUsage, true, bitString(Buffer.from([0x06]), 1)),
      extension(OID.subjectKeyIdentifier, false, octetString(keyIdentifier(publicKey))),
      extension(OID.nameConstraints, true, nameConstraintsValue()),
    ],
  });
  return { cert, key: pkcs8(privateKey) };
}

/**
 * Certificat serveur (localhost, 127.0.0.1, ::1) signé par la CA donnée.
 * @param {{ cert: string, key: string }} ca  PEM de la CA
 * @returns {{ cert: string, key: string }} PEM (clé en PKCS#8)
 */
export function generateServerCertificate(ca, { now = new Date(), days = SERVER_DAYS } = {}) {
  const caCert = new X509Certificate(ca.cert);
  const caKey = createPrivateKey(ca.key);
  // La clé fournie doit être celle du certificat de la CA (sinon la chaîne serait invalide).
  if (!caCert.checkPrivateKey(caKey)) throw new Error('la clé de la CA ne correspond pas à son certificat');
  const caCommonName = /^CN=(.*)$/m.exec(caCert.subject)?.[1];
  if (!caCommonName) throw new Error('certificat de CA sans CN');

  const { publicKey, privateKey } = newKeyPair();
  const notBefore = new Date(now.getTime() - BACKDATE_MS);
  const cert = certificate({
    subject: 'localhost',
    issuer: caCommonName,
    publicKey,
    signingKey: caKey,
    notBefore,
    notAfter: new Date(now.getTime() + days * DAY_MS),
    extensions: [
      extension(OID.basicConstraints, true, sequence()), // CA:FALSE (valeur par défaut : SEQUENCE vide)
      // digitalSignature (bit 0) = 0b1000_0000 ; 7 bits inutilisés.
      extension(OID.keyUsage, true, bitString(Buffer.from([0x80]), 7)),
      extension(OID.extKeyUsage, false, sequence(oid(OID.serverAuth))),
      extension(OID.subjectAltName, false, sequence(...SERVER_NAMES)),
      extension(OID.subjectKeyIdentifier, false, octetString(keyIdentifier(publicKey))),
      // authorityKeyIdentifier : keyIdentifier [0] implicite = identifiant de clé de la CA.
      extension(OID.authorityKeyIdentifier, false,
        sequence(implicitPrimitive(0, keyIdentifier(createPublicKey(caKey))))),
    ],
  });
  return { cert, key: pkcs8(privateKey) };
}

/** CA + certificat serveur, en une fois. */
export function generateCertificates({ now = new Date() } = {}) {
  const ca = generateCa({ now });
  const server = generateServerCertificate(ca, { now });
  return { ca, server };
}
